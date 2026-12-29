// A scripted model for Orchestra tests: an OpenAI-compatible endpoint that plays the lead, the
// builders and the reviewer. The reviewer really reads the merged files, so its verdict depends on
// what V4 merged and not on a counter kept here.
//
// A marker in the user's request chooses the scenario:
//   [stubborn]  builder 1 never fixes its mistake, so the one automatic repair is used up
//   [hold]      builder 1 waits for POST /release before it answers
//   [wait]      the lead waits for POST /release before it answers
//   [broken]    every request fails, as with a rejected key
const http = require('node:http');

const PLAN = [
  { title: 'Write the greeting', brief: 'Create greeting.txt containing hello.', agent: 'builder-1', parallel: true },
  { title: 'Write the farewell', brief: 'Create farewell.txt containing goodbye.', agent: 'builder-2', parallel: true },
  { title: 'Check both files', brief: 'Read both files and confirm their contents.', agent: 'reviewer' },
];
const FILES = ['greeting.txt', 'farewell.txt'];

const card = value => `\`\`\`orchestra\n${JSON.stringify(value)}\n\`\`\``;
const say = content => ({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] });
const callTool = calls => ({
  choices: [{
    finish_reason: 'tool_calls',
    message: {
      role: 'assistant',
      content: null,
      tool_calls: calls.map(([name, args], index) => ({ id: `${name}-${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) } })),
    },
  }],
});

const textOf = content => (Array.isArray(content) ? content.map(part => part?.text || '').join('') : String(content || ''));

function currentTurn(messages) {
  const start = messages.findLastIndex(message => message.role === 'user');
  return { prompt: textOf(messages[start]?.content), toolResults: messages.slice(start + 1).filter(message => message.role === 'tool').map(message => textOf(message.content)) };
}

function review(prompt, toolResults) {
  if (!toolResults.length) return callTool(FILES.map(path => ['read_file', { path }]));
  const [greeting = '', farewell = ''] = toolResults;
  const autoRepair = prompt.includes('Your role is independent verification');
  const problem = !greeting.includes('hello')
    ? { verdict: 'fail', task: 1, evidence: 'greeting.txt does not contain hello.', fix: 'Write hello in greeting.txt.' }
    : !farewell.includes('goodbye')
      ? { verdict: 'fail', task: 2, evidence: 'farewell.txt does not contain goodbye.', fix: 'Write goodbye in farewell.txt.' }
      : { verdict: 'pass', evidence: 'Read greeting.txt and farewell.txt. Both are correct.' };
  if (autoRepair) return say(JSON.stringify(problem));
  const { verdict, evidence } = problem;
  const report = `I read both files. ${evidence}`;
  return say(prompt.includes('end with one line of JSON') ? `${report}\n\n${JSON.stringify({ verdict, evidence })}` : report);
}

function build(prompt, toolResults, task) {
  if (toolResults.length) return say(`Finished ${FILES[task - 1]}.`);
  const wanted = /make it say ([a-z ]+)/i.exec(prompt.slice(prompt.indexOf('Your task:')))?.[1].trim();
  const repairing = prompt.includes('Fix only the reported defect');
  const content = task === 2
    ? wanted || 'goodbye'
    : wanted || (repairing && !prompt.includes('[stubborn]') ? 'hello' : 'helo');
  return callTool([['write_file', { path: FILES[task - 1], content: `${content}\n` }]]);
}

function lead(prompt) {
  if (prompt.includes('The team has finished the plan.')) return say(card({ type: 'done', summary: 'The team finished the two files.', next: [] }));
  if (prompt.includes('Start the plan.')) return say('Starting the team.');
  if (prompt.includes('<orchestra-mode>')) return say(`Here is the plan.\n\n${card({ type: 'plan', tasks: PLAN })}`);
  return say('Scripted reply.');
}

function createOrchestraProvider() {
  let held = [];
  let released = false;
  const requests = [];
  const json = (response, status, value) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
  };
  return http.createServer((request, response) => {
    if (request.url === '/fixture-health') return json(response, 200, { fixture: 'terminal-v4-orchestra' });
    if (request.url === '/requests') return json(response, 200, requests);
    if (request.url === '/release' && request.method === 'POST') {
      released = true;
      held.forEach(answer => answer());
      held = [];
      return json(response, 200, { released });
    }
    if (request.url === '/reset' && request.method === 'POST') {
      released = false;
      held = [];
      requests.length = 0;
      return json(response, 200, { released });
    }
    let input = '';
    request.on('data', chunk => { input += chunk; });
    request.on('end', () => {
      let messages;
      try { messages = JSON.parse(input).messages || []; } catch { return json(response, 400, { error: 'invalid request' }); }
      const { prompt, toolResults } = currentTurn(messages);
      if (prompt.includes('[broken]')) return json(response, 401, { error: { message: 'The scripted model is unavailable.' } });
      const task = Number(/Your task: (\d+)\./.exec(prompt)?.[1]) || 0;
      const role = !task ? 'lead' : task > FILES.length ? 'reviewer' : `builder-${task}`;
      requests.push({ role, turn: toolResults.length ? 'tool-result' : 'prompt' });
      const answer = () => json(response, 200, role === 'lead' ? lead(prompt) : role === 'reviewer' ? review(prompt, toolResults) : build(prompt, toolResults, task));
      const waits = (role === 'builder-1' && prompt.includes('[hold]')) || (role === 'lead' && prompt.includes('[wait]'));
      if (waits && !released) held.push(answer);
      else answer();
    });
  });
}

module.exports = { createOrchestraProvider };

if (require.main === module) {
  const port = Number(process.argv[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Provide a loopback port');
  createOrchestraProvider().listen(port, '127.0.0.1', () => console.log('Scripted Orchestra provider ready'));
}
