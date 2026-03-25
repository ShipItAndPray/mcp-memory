#!/usr/bin/env node

/**
 * mcp-memory — Smart Memory for AI Agents
 * ==========================================
 * Solves the Karpathy problem: "A single question from 2 months ago
 * keeps coming up as a deep interest with undue mentions in perpetuity."
 *
 * How it works:
 * 1. DECAY — memories lose relevance over time (exponential decay)
 *    A question from 2 months ago has ~15% of its original weight.
 *    Unless reinforced by being mentioned again.
 *
 * 2. FREQUENCY — topics mentioned once vs many times are weighted differently
 *    Asked about "rust" once? Relevance = low.
 *    Asked about "rust" 15 times? Relevance = high.
 *
 * 3. REINFORCEMENT — every mention resets the decay clock
 *    If you keep asking about something, it stays relevant.
 *    If you stop, it fades naturally.
 *
 * 4. CATEGORIES — memories are tagged: "one-time question", "recurring interest",
 *    "stated preference", "correction". Different types decay at different rates.
 *
 * 5. RELEVANCE SCORING — when retrieving, memories are ranked by
 *    (base_weight × frequency × decay × category_boost)
 *    not just keyword match.
 *
 * Tools:
 *   remember    — Store a memory with category and context
 *   recall      — Retrieve relevant memories, ranked by smart relevance
 *   forget      — Explicitly remove a memory
 *   reinforce   — Boost a memory (user mentioned it again)
 *   inspect     — See all memories with their decay status and scores
 *   prune       — Remove memories below relevance threshold
 *   stats       — Memory health: total, active, fading, dead
 */

import { createInterface } from 'readline';
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { createHash } from 'crypto';

const STORE_DIR = join(homedir(), '.mcp-memory');
const STORE_FILE = join(STORE_DIR, 'memories.json');

// ═══════════════════════════════════════════════════════════
// Memory Model
// ═══════════════════════════════════════════════════════════

const CATEGORY_CONFIG = {
  'one-time':    { decay_halflife_days: 7,   base_weight: 0.3 },
  'question':    { decay_halflife_days: 14,  base_weight: 0.5 },
  'interest':    { decay_halflife_days: 60,  base_weight: 0.8 },
  'preference':  { decay_halflife_days: 180, base_weight: 1.0 },
  'correction':  { decay_halflife_days: 365, base_weight: 1.0 },
  'fact':        { decay_halflife_days: 365, base_weight: 0.9 },
  'context':     { decay_halflife_days: 30,  base_weight: 0.6 },
};

function createMemory(content, category = 'question', tags = []) {
  const now = Date.now();
  const cat = CATEGORY_CONFIG[category] || CATEGORY_CONFIG['question'];

  return {
    id: createHash('sha256').update(content + now.toString()).digest('hex').slice(0, 12),
    content,
    category,
    tags: typeof tags === 'string' ? tags.split(',').map(t => t.trim()) : tags,
    created_at: now,
    last_reinforced: now,
    mention_count: 1,
    base_weight: cat.base_weight,
    decay_halflife_days: cat.decay_halflife_days,
  };
}

function computeRelevance(memory, now = Date.now()) {
  const age_ms = now - memory.last_reinforced;
  const age_days = age_ms / (1000 * 60 * 60 * 24);

  // Exponential decay: relevance halves every halflife period
  const decay = Math.pow(0.5, age_days / memory.decay_halflife_days);

  // Frequency boost: log scale so it doesn't explode
  const freq_boost = 1 + Math.log2(memory.mention_count);

  // Total relevance
  const relevance = memory.base_weight * decay * freq_boost;

  return {
    relevance: Math.round(relevance * 1000) / 1000,
    decay: Math.round(decay * 1000) / 1000,
    freq_boost: Math.round(freq_boost * 100) / 100,
    age_days: Math.round(age_days * 10) / 10,
    status: relevance > 0.5 ? 'ACTIVE' : relevance > 0.1 ? 'FADING' : 'DEAD',
  };
}

// ═══════════════════════════════════════════════════════════
// Storage
// ═══════════════════════════════════════════════════════════

function loadMemories() {
  if (!existsSync(STORE_DIR)) mkdirSync(STORE_DIR, { recursive: true });
  if (!existsSync(STORE_FILE)) return [];
  try {
    return JSON.parse(readFileSync(STORE_FILE, 'utf-8'));
  } catch { return []; }
}

function saveMemories(memories) {
  if (!existsSync(STORE_DIR)) mkdirSync(STORE_DIR, { recursive: true });
  writeFileSync(STORE_FILE, JSON.stringify(memories, null, 2));
}

// ═══════════════════════════════════════════════════════════
// Tool Handlers
// ═══════════════════════════════════════════════════════════

function handleRemember(args) {
  const { content, category = 'question', tags = '' } = args;
  if (!content) return { error: 'Missing "content"' };

  const validCats = Object.keys(CATEGORY_CONFIG);
  const cat = validCats.includes(category) ? category : 'question';

  const memories = loadMemories();

  // Check for duplicate/similar content — reinforce instead of duplicate
  const existing = memories.find(m =>
    m.content.toLowerCase().includes(content.toLowerCase().slice(0, 50)) ||
    content.toLowerCase().includes(m.content.toLowerCase().slice(0, 50))
  );

  if (existing) {
    existing.mention_count += 1;
    existing.last_reinforced = Date.now();
    // Upgrade category if mentioned enough
    if (existing.mention_count >= 5 && existing.category === 'question') {
      existing.category = 'interest';
      existing.base_weight = CATEGORY_CONFIG['interest'].base_weight;
      existing.decay_halflife_days = CATEGORY_CONFIG['interest'].decay_halflife_days;
    }
    saveMemories(memories);
    const rel = computeRelevance(existing);
    return {
      action: 'reinforced_existing',
      id: existing.id,
      mention_count: existing.mention_count,
      category: existing.category,
      relevance: rel.relevance,
      status: rel.status,
      message: `Memory reinforced (mention #${existing.mention_count}). ${existing.mention_count >= 5 ? 'Upgraded to "interest".' : ''}`
    };
  }

  const memory = createMemory(content, cat, tags);
  memories.push(memory);
  saveMemories(memories);

  const rel = computeRelevance(memory);
  return {
    action: 'created',
    id: memory.id,
    category: memory.category,
    relevance: rel.relevance,
    decay_halflife: `${memory.decay_halflife_days} days`,
    message: `Stored as "${cat}". Will fade to 50% relevance in ${memory.decay_halflife_days} days unless reinforced.`
  };
}

function handleRecall(args) {
  const { query = '', limit = 10, min_relevance = 0.05 } = args;
  const memories = loadMemories();
  const now = Date.now();

  // Score all memories
  let scored = memories.map(m => {
    const rel = computeRelevance(m, now);

    // Text match bonus
    let match_score = 0;
    if (query) {
      const q = query.toLowerCase();
      const c = m.content.toLowerCase();
      const t = (m.tags || []).join(' ').toLowerCase();

      if (c.includes(q)) match_score = 1.0;
      else if (t.includes(q)) match_score = 0.8;
      else {
        // Word overlap
        const qWords = q.split(/\s+/);
        const cWords = c.split(/\s+/);
        const overlap = qWords.filter(w => cWords.some(cw => cw.includes(w))).length;
        match_score = overlap / qWords.length;
      }
    } else {
      match_score = 1.0; // No query = return all
    }

    const final_score = rel.relevance * (0.3 + 0.7 * match_score);

    return {
      id: m.id,
      content: m.content,
      category: m.category,
      tags: m.tags,
      mention_count: m.mention_count,
      relevance: rel.relevance,
      match_score: Math.round(match_score * 100) / 100,
      final_score: Math.round(final_score * 1000) / 1000,
      age_days: rel.age_days,
      status: rel.status,
      decay: rel.decay,
    };
  });

  // Filter and sort
  scored = scored
    .filter(s => s.final_score >= min_relevance)
    .sort((a, b) => b.final_score - a.final_score)
    .slice(0, limit);

  return {
    query: query || '(all)',
    results: scored,
    total_memories: memories.length,
    returned: scored.length,
    message: scored.length === 0
      ? 'No relevant memories found. Either none stored or all have decayed below threshold.'
      : `${scored.length} memories found, ranked by relevance × match.`
  };
}

function handleForget(args) {
  const { id, content } = args;
  if (!id && !content) return { error: 'Provide "id" or "content" to forget' };

  let memories = loadMemories();
  const before = memories.length;

  if (id) {
    memories = memories.filter(m => m.id !== id);
  } else {
    const c = content.toLowerCase();
    memories = memories.filter(m => !m.content.toLowerCase().includes(c));
  }

  saveMemories(memories);
  const removed = before - memories.length;
  return { removed, remaining: memories.length };
}

function handleReinforce(args) {
  const { id, content } = args;
  if (!id && !content) return { error: 'Provide "id" or "content" to reinforce' };

  const memories = loadMemories();
  let target;

  if (id) {
    target = memories.find(m => m.id === id);
  } else {
    const c = content.toLowerCase();
    target = memories.find(m => m.content.toLowerCase().includes(c));
  }

  if (!target) return { error: 'Memory not found' };

  target.mention_count += 1;
  target.last_reinforced = Date.now();

  if (target.mention_count >= 5 && target.category === 'question') {
    target.category = 'interest';
    target.base_weight = CATEGORY_CONFIG['interest'].base_weight;
    target.decay_halflife_days = CATEGORY_CONFIG['interest'].decay_halflife_days;
  }

  saveMemories(memories);
  const rel = computeRelevance(target);

  return {
    id: target.id,
    content: target.content,
    mention_count: target.mention_count,
    category: target.category,
    relevance: rel.relevance,
    status: rel.status,
    message: `Reinforced. Mention #${target.mention_count}. Decay clock reset.`
  };
}

function handleInspect() {
  const memories = loadMemories();
  const now = Date.now();

  const inspected = memories.map(m => {
    const rel = computeRelevance(m, now);
    return {
      id: m.id,
      content: m.content.slice(0, 80) + (m.content.length > 80 ? '...' : ''),
      category: m.category,
      mentions: m.mention_count,
      age_days: rel.age_days,
      relevance: rel.relevance,
      decay: rel.decay,
      status: rel.status,
    };
  }).sort((a, b) => b.relevance - a.relevance);

  return { memories: inspected, total: inspected.length };
}

function handlePrune(args) {
  const { threshold = 0.05 } = args;
  const memories = loadMemories();
  const now = Date.now();
  const before = memories.length;

  const surviving = memories.filter(m => {
    const rel = computeRelevance(m, now);
    return rel.relevance >= threshold;
  });

  saveMemories(surviving);
  return {
    pruned: before - surviving.length,
    remaining: surviving.length,
    threshold,
    message: `Removed ${before - surviving.length} memories below ${threshold} relevance.`
  };
}

function handleStats() {
  const memories = loadMemories();
  const now = Date.now();

  let active = 0, fading = 0, dead = 0;
  const categories = {};

  for (const m of memories) {
    const rel = computeRelevance(m, now);
    if (rel.status === 'ACTIVE') active++;
    else if (rel.status === 'FADING') fading++;
    else dead++;

    categories[m.category] = (categories[m.category] || 0) + 1;
  }

  return {
    total: memories.length,
    active,
    fading,
    dead,
    categories,
    health: dead > active ? 'NEEDS PRUNING' : active > 0 ? 'HEALTHY' : 'EMPTY',
    store_path: STORE_FILE,
  };
}

// ═══════════════════════════════════════════════════════════
// MCP Server
// ═══════════════════════════════════════════════════════════

class MCPMemoryServer {
  constructor() { this.version = '0.1.0'; }

  getToolDefinitions() {
    return [
      {
        name: 'remember',
        description: 'Store a memory about the user. Automatically detects duplicates and reinforces existing memories instead. Categories: one-time, question, interest, preference, correction, fact, context. Each category decays at a different rate.',
        inputSchema: {
          type: 'object',
          properties: {
            content: { type: 'string', description: 'What to remember' },
            category: { type: 'string', enum: Object.keys(CATEGORY_CONFIG), description: 'Memory type. "one-time" decays in 7 days. "preference" lasts 6 months. Default: question (14 days)' },
            tags: { type: 'string', description: 'Comma-separated tags for better recall matching' }
          },
          required: ['content']
        }
      },
      {
        name: 'recall',
        description: 'Retrieve relevant memories ranked by smart relevance (decay × frequency × match). Old one-time questions naturally rank low. Frequent interests rank high.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'What to search for. Leave empty to see all memories ranked by relevance.' },
            limit: { type: 'number', description: 'Max results (default: 10)' },
            min_relevance: { type: 'number', description: 'Minimum relevance score 0-1 (default: 0.05)' }
          }
        }
      },
      {
        name: 'forget',
        description: 'Explicitly delete a memory by ID or content match.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Memory ID' },
            content: { type: 'string', description: 'Content to match (partial match)' }
          }
        }
      },
      {
        name: 'reinforce',
        description: 'The user mentioned this topic again — boost its relevance and reset decay clock. After 5 mentions, "question" auto-upgrades to "interest".',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Memory ID' },
            content: { type: 'string', description: 'Content to match' }
          }
        }
      },
      {
        name: 'inspect',
        description: 'See all memories with decay status, relevance scores, and ages. Debug view.',
        inputSchema: { type: 'object', properties: {} }
      },
      {
        name: 'prune',
        description: 'Remove memories that have decayed below a relevance threshold. Cleans up old one-time questions automatically.',
        inputSchema: {
          type: 'object',
          properties: {
            threshold: { type: 'number', description: 'Remove memories below this relevance (default: 0.05)' }
          }
        }
      },
      {
        name: 'stats',
        description: 'Memory health overview: active, fading, and dead memories by category.',
        inputSchema: { type: 'object', properties: {} }
      }
    ];
  }

  handleRequest(request) {
    const { method, params, id } = request;

    switch (method) {
      case 'initialize':
        return { jsonrpc: '2.0', id, result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'mcp-memory', version: this.version }
        }};
      case 'notifications/initialized': return null;
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: this.getToolDefinitions() } };
      case 'tools/call': {
        const name = params?.name;
        const args = params?.arguments || {};
        let result;
        try {
          switch (name) {
            case 'remember': result = handleRemember(args); break;
            case 'recall': result = handleRecall(args); break;
            case 'forget': result = handleForget(args); break;
            case 'reinforce': result = handleReinforce(args); break;
            case 'inspect': result = handleInspect(); break;
            case 'prune': result = handlePrune(args); break;
            case 'stats': result = handleStats(); break;
            default: result = { error: `Unknown tool: ${name}` };
          }
        } catch (e) { result = { error: e.message }; }
        return { jsonrpc: '2.0', id, result: {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
        }};
      }
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    }
  }

  run() {
    const rl = createInterface({ input: process.stdin, terminal: false });
    rl.on('line', (line) => {
      try {
        const request = JSON.parse(line);
        const response = this.handleRequest(request);
        if (response) process.stdout.write(JSON.stringify(response) + '\n');
      } catch (e) {
        if (e instanceof SyntaxError) return;
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: null, error: { code: -32700, message: e.message }
        }) + '\n');
      }
    });
    process.stderr.write('mcp-memory server running\n');
  }
}

new MCPMemoryServer().run();
