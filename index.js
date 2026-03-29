#!/usr/bin/env node

/**
 * mcp-memory v0.2.0 — Smart Memory for AI Agents
 * =================================================
 * Solves the Karpathy problem: "A single question from 2 months ago
 * keeps coming up as a deep interest with undue mentions in perpetuity."
 *
 * v0.2.0 — The "Kshetra" release (memory as field, not as action)
 *
 * Changes from v0.1.0:
 * 1. PROMPTS capability — injects active memories into system prompt at init
 *    Agent never needs to "decide" to recall. Memories are just THERE.
 * 2. Auto-categorization — infers category from content patterns
 *    Agent doesn't need to think about categories.
 * 3. Recall auto-reinforces — searching for a topic counts as a mention
 *    No separate "reinforce" tool needed.
 * 4. Auto-prune on recall — dead memories cleaned up automatically
 *    No separate "prune" tool needed.
 * 5. Reduced to 4 tools — remember, recall, forget, inspect
 *    Less cognitive load = higher adoption.
 * 6. Bigram similarity dedup — "User likes Python" won't duplicate
 *    "User prefers Python for web scraping"
 *
 * Tools:
 *   remember  — Store a memory (auto-categorizes, auto-deduplicates)
 *   recall    — Retrieve memories (auto-reinforces matches, auto-prunes dead)
 *   forget    — Explicitly remove a memory
 *   inspect   — Debug view: all memories with decay status and scores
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

// ═══════════════════════════════════════════════════════════
// Auto-categorization — infer category from content
// ═══════════════════════════════════════════════════════════

const CATEGORY_SIGNALS = [
  { cat: 'preference', test: t => /\b(prefers?|likes?|favorite|always uses?|wants?|chooses?|hates?|avoids?|never uses?|rather)\b/i.test(t) },
  { cat: 'correction', test: t => /\b(correct(ed|ion)?|actually|not .{1,20}(but|rather)|wrong|mistake|meant|instead)\b/i.test(t) },
  { cat: 'fact', test: t => /\b(works? (at|for|as)|is a[n]? \w+(er|ist|or|ant|eer)|lives? in|located in|role|name is|\d+ years?)\b/i.test(t) },
  { cat: 'context', test: t => /\b(currently|working on|building|project|deadline|sprint|this week|right now)\b/i.test(t) },
  { cat: 'one-time', test: t => /\b(what is|how to|what does|explain|define|where is|when did)\b/i.test(t) },
];

function autoCategory(content) {
  for (const { cat, test } of CATEGORY_SIGNALS) {
    if (test(content)) return cat;
  }
  return 'question';
}

// ═══════════════════════════════════════════════════════════
// Similarity — bigram overlap for smarter dedup + matching
// ═══════════════════════════════════════════════════════════

function tokenize(text) {
  return text.toLowerCase().replace(/[^a-z0-9 ]/g, '').split(/\s+/).filter(w => w.length > 1);
}

function similarity(a, b) {
  const wordsA = tokenize(a);
  const wordsB = tokenize(b);
  if (wordsA.length === 0 || wordsB.length === 0) return 0;

  // Build bigram sets (unigrams + bigrams)
  const setA = new Set(wordsA);
  const setB = new Set(wordsB);
  for (let i = 0; i < wordsA.length - 1; i++) setA.add(wordsA[i] + ' ' + wordsA[i + 1]);
  for (let i = 0; i < wordsB.length - 1; i++) setB.add(wordsB[i] + ' ' + wordsB[i + 1]);

  let overlap = 0;
  for (const gram of setA) {
    if (setB.has(gram)) overlap++;
  }
  return overlap / Math.max(setA.size, setB.size);
}

// ═══════════════════════════════════════════════════════════
// Core functions (unchanged math)
// ═══════════════════════════════════════════════════════════

function createMemory(content, category = null, tags = []) {
  const now = Date.now();
  const cat = category && CATEGORY_CONFIG[category] ? category : autoCategory(content);
  const config = CATEGORY_CONFIG[cat];

  return {
    id: createHash('sha256').update(content + now.toString()).digest('hex').slice(0, 12),
    content,
    category: cat,
    tags: typeof tags === 'string' ? tags.split(',').map(t => t.trim()).filter(Boolean) : tags,
    created_at: now,
    last_reinforced: now,
    mention_count: 1,
    base_weight: config.base_weight,
    decay_halflife_days: config.decay_halflife_days,
  };
}

function computeRelevance(memory, now = Date.now()) {
  const age_ms = now - memory.last_reinforced;
  const age_days = age_ms / (1000 * 60 * 60 * 24);
  const decay = Math.pow(0.5, age_days / memory.decay_halflife_days);
  const freq_boost = 1 + Math.log2(memory.mention_count);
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
// Storage (unchanged)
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
// Reinforcement helper (shared by remember + recall)
// ═══════════════════════════════════════════════════════════

function reinforceMemory(memory) {
  memory.mention_count += 1;
  memory.last_reinforced = Date.now();
  if (memory.mention_count >= 5 && memory.category === 'question') {
    memory.category = 'interest';
    memory.base_weight = CATEGORY_CONFIG['interest'].base_weight;
    memory.decay_halflife_days = CATEGORY_CONFIG['interest'].decay_halflife_days;
  }
}

// ═══════════════════════════════════════════════════════════
// Tool Handlers
// ═══════════════════════════════════════════════════════════

function handleRemember(args) {
  const { content, category = null, tags = '' } = args;
  if (!content) return { error: 'Missing "content"' };

  const memories = loadMemories();

  // Semantic dedup: find most similar existing memory
  let bestMatch = null;
  let bestScore = 0;
  for (const m of memories) {
    const score = similarity(content, m.content);
    if (score > bestScore) {
      bestScore = score;
      bestMatch = m;
    }
  }

  // Conflict detection FIRST: preferences that overlap but differ = supersede
  // "prefers dark mode" and "prefers light mode" are similar but contradictory
  const inferredCat = category && CATEGORY_CONFIG[category] ? category : autoCategory(content);
  if (inferredCat === 'preference' && bestMatch && bestScore > 0.25 && bestMatch.category === 'preference'
      && content.toLowerCase() !== bestMatch.content.toLowerCase()) {
    const old = bestMatch.content;
    bestMatch.content = content;
    bestMatch.last_reinforced = Date.now();
    bestMatch.mention_count += 1;
    saveMemories(memories);
    const rel = computeRelevance(bestMatch);
    return {
      action: 'superseded',
      id: bestMatch.id,
      old_content: old,
      new_content: content,
      relevance: rel.relevance,
      message: `Preference updated: "${old}" → "${content}"`
    };
  }

  // High similarity (>0.5) = reinforce existing (not a preference conflict)
  if (bestMatch && bestScore > 0.5) {
    reinforceMemory(bestMatch);
    // Keep the longer/newer content
    if (content.length > bestMatch.content.length) {
      bestMatch.content = content;
    }
    saveMemories(memories);
    const rel = computeRelevance(bestMatch);
    return {
      action: 'reinforced_existing',
      id: bestMatch.id,
      mention_count: bestMatch.mention_count,
      category: bestMatch.category,
      relevance: rel.relevance,
      status: rel.status,
      similarity: Math.round(bestScore * 100) + '%',
      message: `Reinforced (mention #${bestMatch.mention_count}, ${Math.round(bestScore * 100)}% similar).${bestMatch.mention_count >= 5 && bestMatch.category === 'interest' ? ' Upgraded to interest.' : ''}`
    };
  }

  // New memory
  const memory = createMemory(content, category, tags);
  memories.push(memory);
  saveMemories(memories);

  const rel = computeRelevance(memory);
  return {
    action: 'created',
    id: memory.id,
    category: memory.category,
    auto_categorized: !category,
    relevance: rel.relevance,
    decay_halflife: `${memory.decay_halflife_days} days`,
    message: `Stored as "${memory.category}"${!category ? ' (auto)' : ''}. Fades 50% in ${memory.decay_halflife_days}d.`
  };
}

function handleRecall(args) {
  const { query = '', limit = 10, min_relevance = 0.05 } = args;
  let memories = loadMemories();
  const now = Date.now();
  let pruned = 0;

  // Auto-prune dead memories on every recall
  const before = memories.length;
  memories = memories.filter(m => computeRelevance(m, now).relevance >= 0.01);
  pruned = before - memories.length;
  if (pruned > 0) saveMemories(memories);

  // Score all memories
  let scored = memories.map(m => {
    const rel = computeRelevance(m, now);

    let match_score = 0;
    if (query) {
      // Use similarity function instead of basic substring
      match_score = similarity(query, m.content);
      // Also check tags
      const tagText = (m.tags || []).join(' ');
      if (tagText) {
        match_score = Math.max(match_score, similarity(query, tagText) * 0.8);
      }
    } else {
      match_score = 1.0; // No query = return all
    }

    const final_score = rel.relevance * (0.3 + 0.7 * match_score);

    return {
      _memory: m, // internal ref for auto-reinforce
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

  // Auto-reinforce: if query matched well enough to be the top result, it's a mention
  if (query && scored.length > 0 && scored[0].match_score > 0.25) {
    reinforceMemory(scored[0]._memory);
    saveMemories(memories);
    scored[0].mention_count = scored[0]._memory.mention_count;
  }

  // Strip internal refs from output
  const results = scored.map(({ _memory, ...rest }) => rest);

  return {
    query: query || '(all)',
    results,
    total_memories: memories.length,
    returned: results.length,
    auto_pruned: pruned,
    message: results.length === 0
      ? 'No relevant memories found.'
      : `${results.length} memories found.${pruned > 0 ? ` ${pruned} dead memories pruned.` : ''}`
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
    // Use similarity for fuzzy forget — lower threshold since user intent is clear
    const c = content.toLowerCase();
    memories = memories.filter(m => {
      if (m.content.toLowerCase().includes(c)) return false;
      if (similarity(content, m.content) > 0.25) return false;
      return true;
    });
  }

  saveMemories(memories);
  const removed = before - memories.length;
  return { removed, remaining: memories.length, message: `Forgot ${removed} memor${removed === 1 ? 'y' : 'ies'}.` };
}

function handleInspect() {
  const memories = loadMemories();
  const now = Date.now();

  let active = 0, fading = 0, dead = 0;
  const categories = {};

  const inspected = memories.map(m => {
    const rel = computeRelevance(m, now);
    if (rel.status === 'ACTIVE') active++;
    else if (rel.status === 'FADING') fading++;
    else dead++;
    categories[m.category] = (categories[m.category] || 0) + 1;

    return {
      id: m.id,
      content: m.content.slice(0, 100) + (m.content.length > 100 ? '...' : ''),
      category: m.category,
      mentions: m.mention_count,
      age_days: rel.age_days,
      relevance: rel.relevance,
      decay: rel.decay,
      status: rel.status,
    };
  }).sort((a, b) => b.relevance - a.relevance);

  return {
    total: inspected.length,
    active,
    fading,
    dead,
    categories,
    health: dead > active ? 'NEEDS_PRUNING' : active > 0 ? 'HEALTHY' : 'EMPTY',
    memories: inspected,
    store_path: STORE_FILE,
  };
}

// ═══════════════════════════════════════════════════════════
// System Prompt Injection — memories as context, not as action
// ═══════════════════════════════════════════════════════════

function getMemoryPrompt() {
  const memories = loadMemories();
  if (memories.length === 0) return null;

  const now = Date.now();
  const active = memories
    .map(m => ({ ...m, ...computeRelevance(m, now) }))
    .filter(m => m.relevance >= 0.1)
    .sort((a, b) => b.relevance - a.relevance)
    .slice(0, 20);

  if (active.length === 0) return null;

  const lines = active.map(m =>
    `- [${m.category}] ${m.content} (relevance: ${m.relevance}, mentions: ${m.mention_count})`
  );

  return `What you know about this user (from prior sessions):\n${lines.join('\n')}\n\nUse this knowledge naturally. Do NOT list these memories to the user. Call "remember" when you learn new facts, preferences, or corrections. Call "recall" to search for specific memories.`;
}

// ═══════════════════════════════════════════════════════════
// MCP Server
// ═══════════════════════════════════════════════════════════

class MCPMemoryServer {
  constructor() { this.version = '0.2.0'; }

  getToolDefinitions() {
    return [
      {
        name: 'remember',
        description: 'IMPORTANT: Call this whenever the user reveals a preference, fact about themselves, correction, or recurring interest. Auto-categorizes if no category given. Auto-deduplicates similar content. Categories: one-time (7d), question (14d), interest (60d), preference (180d), correction (365d), fact (365d), context (30d).',
        inputSchema: {
          type: 'object',
          properties: {
            content: { type: 'string', description: 'What to remember. Keep concise — under 20 words.' },
            category: { type: 'string', enum: Object.keys(CATEGORY_CONFIG), description: 'Optional. Auto-detected if omitted.' },
            tags: { type: 'string', description: 'Optional comma-separated tags.' }
          },
          required: ['content']
        }
      },
      {
        name: 'recall',
        description: 'Search memories by topic. Auto-reinforces strong matches. Auto-prunes dead memories. Leave query empty to get all active memories ranked by relevance.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search query. Leave empty for all.' },
            limit: { type: 'number', description: 'Max results. Default: 10.' },
            min_relevance: { type: 'number', description: 'Min relevance 0-1. Default: 0.05.' }
          }
        }
      },
      {
        name: 'forget',
        description: 'Delete a memory by ID or content match (fuzzy). Use when the user says to forget something.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Memory ID (from inspect)' },
            content: { type: 'string', description: 'Fuzzy content match' }
          }
        }
      },
      {
        name: 'inspect',
        description: 'Debug view: all memories with decay status, relevance scores, ages, and health stats. Also shows category breakdown.',
        inputSchema: { type: 'object', properties: {} }
      },
    ];
  }

  getPromptDefinitions() {
    const prompt = getMemoryPrompt();
    if (!prompt) return [];
    return [
      {
        name: 'user-memory',
        description: 'Active memories about this user from prior sessions',
        arguments: [],
      }
    ];
  }

  handleRequest(request) {
    const { method, params, id } = request;

    switch (method) {
      case 'initialize':
        return { jsonrpc: '2.0', id, result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {}, prompts: {} },
          serverInfo: { name: 'mcp-memory', version: this.version }
        }};

      case 'notifications/initialized': return null;

      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: this.getToolDefinitions() } };

      case 'prompts/list':
        return { jsonrpc: '2.0', id, result: { prompts: this.getPromptDefinitions() } };

      case 'prompts/get': {
        const prompt = getMemoryPrompt();
        return { jsonrpc: '2.0', id, result: {
          description: 'Active memories about this user',
          messages: prompt ? [
            { role: 'user', content: { type: 'text', text: prompt } }
          ] : []
        }};
      }

      case 'tools/call': {
        const name = params?.name;
        const args = params?.arguments || {};
        let result;
        try {
          switch (name) {
            case 'remember': result = handleRemember(args); break;
            case 'recall': result = handleRecall(args); break;
            case 'forget': result = handleForget(args); break;
            case 'inspect': result = handleInspect(); break;
            // Backwards compat: old tools still work
            case 'reinforce': result = handleRemember({ content: args.content || args.id, category: null }); break;
            case 'prune': result = handleRecall({ query: '', limit: 0 }); break;
            case 'stats': result = handleInspect(); break;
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
    process.stderr.write('mcp-memory v0.2.0 running\n');
  }
}

new MCPMemoryServer().run();
