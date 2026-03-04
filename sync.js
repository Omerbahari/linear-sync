#!/usr/bin/env node
/**
 * Linear ↔ OpenClaw Bidirectional Sync
 * 
 * PULL: Detects changes in Linear since last sync → writes diffs to memory/linear-changes.md
 * PUSH: Reads memory/linear-push.jsonl → creates/updates issues in Linear
 * BOARD: Generates memory/linear-board.md with current state
 * 
 * Usage:
 *   node sync.js pull     — Check Linear for changes, write to changes file
 *   node sync.js push     — Read push queue, create/update Linear issues
 *   node sync.js board    — Generate current board state
 *   node sync.js full     — Pull + Push + Board (for heartbeat)
 *   node sync.js test     — Verify sync is working with test issues
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const SYNC_STATE_FILE = CONFIG.syncFile;
const BOARD_FILE = CONFIG.statusFile;
const CHANGES_FILE = path.join(path.dirname(CONFIG.syncFile), 'linear-changes.md');
const PUSH_FILE = path.join(path.dirname(CONFIG.syncFile), 'linear-push.jsonl');

// --- GraphQL Helper ---
async function linear(query, variables = {}) {
  const resp = await fetch('https://api.linear.app/graphql', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': CONFIG.token,
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = await resp.json();
  if (json.errors) {
    console.error('GraphQL errors:', JSON.stringify(json.errors, null, 2));
    throw new Error(json.errors[0].message);
  }
  return json.data;
}

// --- Load/Save sync state ---
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(SYNC_STATE_FILE, 'utf8'));
  } catch {
    return { lastSync: null, issues: {} };
  }
}

function saveState(state) {
  state.lastSync = new Date().toISOString();
  fs.writeFileSync(SYNC_STATE_FILE, JSON.stringify(state, null, 2));
}

// --- PULL: Detect changes from Linear ---
async function pull() {
  const state = loadState();
  const since = state.lastSync || new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  
  console.log(`📥 Pulling changes since ${since}...`);

  // Fetch all issues, including recent comments
  const data = await linear(`{
    team(id: "${CONFIG.teamId}") {
      issues(first: 100, orderBy: updatedAt) {
        nodes {
          id identifier title description
          state { id name type }
          priority priorityLabel
          labels { nodes { id name } }
          comments(first: 10) { 
            nodes { id body createdAt updatedAt user { name } } 
          }
          updatedAt createdAt
        }
      }
    }
  }`);

  const issues = data.team.issues.nodes;
  const changes = [];
  const newState = { ...state, issues: {} };

  for (const issue of issues) {
    const prev = state.issues[issue.id];
    const current = {
      identifier: issue.identifier,
      title: issue.title,
      state: issue.state.name,
      stateType: issue.state.type,
      priority: issue.priority,
      labels: issue.labels.nodes.map(l => l.name),
      commentCount: issue.comments.nodes.length,
      lastComment: issue.comments.nodes[0]?.body || null,
      lastCommentBy: issue.comments.nodes[0]?.user?.name || null,
      updatedAt: issue.updatedAt,
    };

    newState.issues[issue.id] = current;

    if (!prev) {
      // New issue (not tracked before)
      if (new Date(issue.createdAt) > new Date(since)) {
        changes.push({
          type: 'new_issue',
          issue: issue.identifier,
          title: issue.title,
          state: issue.state.name,
          labels: current.labels,
          description: issue.description,
        });
      }
      continue;
    }

    // Status changed?
    if (prev.state !== current.state) {
      changes.push({
        type: 'status_change',
        issue: issue.identifier,
        title: issue.title,
        from: prev.state,
        to: current.state,
        labels: current.labels,
      });
    }

    // New comments?
    if (current.commentCount > prev.commentCount) {
      const newComments = issue.comments.nodes.filter(c => 
        new Date(c.createdAt) > new Date(since)
      );
      for (const comment of newComments) {
        changes.push({
          type: 'new_comment',
          issue: issue.identifier,
          title: issue.title,
          by: comment.user?.name || 'unknown',
          body: comment.body,
        });
      }
    }

    // Priority changed?
    if (prev.priority !== current.priority) {
      changes.push({
        type: 'priority_change',
        issue: issue.identifier,
        title: issue.title,
        from: prev.priority,
        to: current.priority,
      });
    }

    // Labels changed?
    const prevLabels = new Set(prev.labels);
    const currLabels = new Set(current.labels);
    const added = current.labels.filter(l => !prevLabels.has(l));
    const removed = prev.labels.filter(l => !currLabels.has(l));
    if (added.length || removed.length) {
      changes.push({
        type: 'label_change',
        issue: issue.identifier,
        title: issue.title,
        added,
        removed,
      });
    }
  }

  // Write changes file
  if (changes.length > 0) {
    const timestamp = new Date().toLocaleString('en-IL', { timeZone: 'Asia/Jerusalem' });
    let md = `\n## Linear Changes — ${timestamp}\n\n`;
    
    for (const change of changes) {
      switch (change.type) {
        case 'new_issue':
          md += `- 🆕 **${change.issue}** "${change.title}" created (${change.state}) [${change.labels.join(', ')}]\n`;
          break;
        case 'status_change':
          md += `- 🔄 **${change.issue}** "${change.title}" moved: ${change.from} → **${change.to}**\n`;
          break;
        case 'new_comment':
          md += `- 💬 **${change.issue}** "${change.title}" — comment by ${change.by}: "${change.body.substring(0, 100)}"\n`;
          break;
        case 'priority_change':
          md += `- ⚡ **${change.issue}** "${change.title}" priority changed: ${change.from} → ${change.to}\n`;
          break;
        case 'label_change':
          md += `- 🏷️ **${change.issue}** "${change.title}" labels: ${change.added.length ? '+' + change.added.join(', ') : ''} ${change.removed.length ? '-' + change.removed.join(', ') : ''}\n`;
          break;
      }
    }

    // Append to changes file
    fs.appendFileSync(CHANGES_FILE, md);
    console.log(`✅ ${changes.length} changes detected, written to ${CHANGES_FILE}`);
  } else {
    console.log('✅ No changes detected');
  }

  saveState(newState);
  return changes;
}

// --- PUSH: Create/update issues from queue ---
async function push() {
  if (!fs.existsSync(PUSH_FILE)) {
    console.log('📤 No push queue found');
    return;
  }

  const lines = fs.readFileSync(PUSH_FILE, 'utf8').trim().split('\n').filter(Boolean);
  if (!lines.length) {
    console.log('📤 Push queue empty');
    return;
  }

  console.log(`📤 Processing ${lines.length} push items...`);
  const processed = [];

  for (const line of lines) {
    try {
      const item = JSON.parse(line);

      if (item.action === 'create') {
        const data = await linear(`mutation {
          issueCreate(input: {
            teamId: "${CONFIG.teamId}"
            title: "${item.title.replace(/"/g, '\\"')}"
            description: "${(item.description || '').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"
            stateId: "${CONFIG.states[item.state || 'todo']}"
            priority: ${item.priority || 2}
            ${item.labelIds ? `labelIds: ${JSON.stringify(item.labelIds)}` : ''}
          }) { success issue { identifier url } }
        }`);
        console.log(`  ✅ Created: ${data.issueCreate.issue.identifier} — ${item.title}`);
        processed.push(line);
      }

      if (item.action === 'update_status') {
        const data = await linear(`mutation {
          issueUpdate(id: "${item.issueId}", input: {
            stateId: "${CONFIG.states[item.state]}"
          }) { success issue { identifier state { name } } }
        }`);
        console.log(`  ✅ Updated: ${data.issueUpdate.issue.identifier} → ${data.issueUpdate.issue.state.name}`);
        processed.push(line);
      }

      if (item.action === 'comment') {
        await linear(`mutation {
          commentCreate(input: {
            issueId: "${item.issueId}"
            body: "${item.body.replace(/"/g, '\\"').replace(/\n/g, '\\n')}"
          }) { success }
        }`);
        console.log(`  ✅ Comment added to ${item.issueId}`);
        processed.push(line);
      }
    } catch (e) {
      console.error(`  ❌ Error processing: ${line.substring(0, 80)}... — ${e.message}`);
    }
  }

  // Clear processed items
  const remaining = lines.filter(l => !processed.includes(l));
  fs.writeFileSync(PUSH_FILE, remaining.join('\n') + (remaining.length ? '\n' : ''));
  console.log(`📤 Done. ${processed.length} processed, ${remaining.length} remaining.`);
}

// --- BOARD: Generate current board state ---
async function board() {
  console.log('📊 Generating board...');

  const data = await linear(`{
    team(id: "${CONFIG.teamId}") {
      issues(first: 100, orderBy: updatedAt) {
        nodes {
          id identifier title
          state { name type }
          priority priorityLabel
          labels { nodes { name } }
          comments(first: 3) { nodes { body createdAt user { name } } }
          updatedAt
        }
      }
    }
  }`);

  const issues = data.team.issues.nodes;
  const byState = {};
  for (const issue of issues) {
    const state = issue.state.name;
    if (!byState[state]) byState[state] = [];
    byState[state].push(issue);
  }

  const timestamp = new Date().toLocaleString('en-IL', { timeZone: 'Asia/Jerusalem' });
  let md = `# 🎛️ Ronen OS — Linear Board\n*Last sync: ${timestamp}*\n\n`;

  const stateOrder = ['In Progress', 'In Review', 'Todo', 'Backlog', 'Done', 'Canceled'];
  const stateEmoji = { 'In Progress': '🟢', 'In Review': '👀', 'Todo': '📥', 'Backlog': '📦', 'Done': '✅', 'Canceled': '❌' };

  for (const state of stateOrder) {
    const items = byState[state];
    if (!items || !items.length) continue;

    md += `## ${stateEmoji[state] || '📋'} ${state}\n`;
    for (const issue of items) {
      const labels = issue.labels.nodes.map(l => l.name).join(', ');
      const prio = issue.priorityLabel || '';
      md += `- **${issue.identifier}** ${issue.title} [${labels}] ${prio}\n`;
      
      // Show latest comment if exists
      if (issue.comments.nodes.length > 0) {
        const c = issue.comments.nodes[0];
        md += `  > 💬 ${c.user?.name || '?'}: ${c.body.substring(0, 80)}\n`;
      }
    }
    md += '\n';
  }

  fs.writeFileSync(BOARD_FILE, md);
  console.log(`✅ Board written to ${BOARD_FILE}`);
}

// --- TEST: Verify the sync ---
async function test() {
  console.log('🧪 Running sync test...\n');

  // 1. Pull current state (baseline)
  console.log('Step 1: Pull baseline...');
  await pull();
  
  // 2. Generate board
  console.log('\nStep 2: Generate board...');
  await board();

  // 3. Show current board
  const boardContent = fs.readFileSync(BOARD_FILE, 'utf8');
  console.log('\n--- Current Board ---');
  console.log(boardContent);

  // 4. Check state file
  const state = loadState();
  const issueCount = Object.keys(state.issues).length;
  console.log(`\n--- Sync State ---`);
  console.log(`Issues tracked: ${issueCount}`);
  console.log(`Last sync: ${state.lastSync}`);
  
  console.log('\n🧪 Test complete! To test change detection:');
  console.log('1. Go to Linear and change an issue status');
  console.log('2. Run: node sync.js pull');
  console.log('3. Check memory/linear-changes.md for detected changes');
}

// --- Main ---
const cmd = process.argv[2] || 'full';

(async () => {
  try {
    switch (cmd) {
      case 'pull': await pull(); break;
      case 'push': await push(); break;
      case 'board': await board(); break;
      case 'full': await pull(); await push(); await board(); break;
      case 'test': await test(); break;
      default: console.log('Usage: node sync.js [pull|push|board|full|test]');
    }
  } catch (e) {
    console.error('Fatal:', e.message);
    process.exit(1);
  }
})();
