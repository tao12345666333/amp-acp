import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildAmpArchiveArgs,
  buildAmpCliArgs,
  buildAmpRenameArgs,
  buildAmpSdkOptions,
  createAmpTransport,
  createCliTransport,
  isAmpThreadId,
  isCompiledBinary,
  renameAmpThread,
  resolvePluginReadyTimeout,
  setAmpThreadArchived,
  type AmpExecutionOptions,
  type AmpPromptContent,
  type AmpStreamMessage,
  type AmpTransport,
} from './amp-transport.js';

const baseOptions: AmpExecutionOptions = {
  cwd: '/tmp/project',
  env: { TERM: 'dumb' },
};

let fixtureDir: string;
let fixturePath: string;

beforeAll(async () => {
  fixtureDir = await mkdtemp(path.join(os.tmpdir(), 'amp-transport-test-'));
  fixturePath = path.join(fixtureDir, 'fake-amp.mjs');
  await writeFile(fixturePath, `
import { createInterface } from 'node:readline';
import { existsSync, writeFileSync } from 'node:fs';
process.on('SIGTERM', () => setTimeout(() => process.exit(0), 25));
let initialized = false;
let repeatPending = false;
// Keep init first in the stream: lines that arrive while it is delayed wait for it.
let initPending;
const repeatMarker = ${JSON.stringify(path.join(fixtureDir, 'repeat-seen'))};
createInterface({ input: process.stdin }).on('line', (line) => {
  if (initPending) initPending.then(() => handleLine(line));
  else handleLine(line);
});
function handleLine(line) {
  const input = JSON.parse(line);
  const prompt = input.message.content.map((part) => part.text).join('');
  if (prompt === 'fail') {
    console.error('fixture failure');
    process.exit(2);
  }
  if (!initialized) {
    initialized = true;
    const init = () => console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'T-cli-test', process_id: process.pid }));
    if (prompt === 'early wait') {
      initPending = new Promise((resolve) => setTimeout(() => {
        init();
        initPending = undefined;
        resolve();
      }, 5));
      return;
    }
    init();
  }
  if (prompt === 'repeat' && !input.steer && !existsSync(repeatMarker)) {
    writeFileSync(repeatMarker, 'seen');
    repeatPending = true;
    setTimeout(() => {
      console.log(JSON.stringify({ type: 'user', message: { content: input.message.content } }));
      console.log(JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'stale repeated output' }], stop_reason: 'end_turn' },
      }));
      repeatPending = false;
    }, 30);
    return;
  }
  if (prompt === 'repeat' && input.steer && repeatPending) {
    setTimeout(() => {
      console.log(JSON.stringify({ type: 'user', message: { content: input.message.content } }));
      console.log(JSON.stringify({
        type: 'assistant',
        parent_tool_use_id: null,
        message: { content: [{ type: 'text', text: prompt }], stop_reason: 'end_turn' },
        result: { prompt, content: input.message.content, steer: input.steer, processId: process.pid },
      }));
    }, 40);
    return;
  }
  console.log(JSON.stringify({ type: 'user', message: { content: input.message.content } }));
  if (prompt === 'malformed') {
    process.stdout.write('not-json\\n');
    return;
  }
  if (prompt === 'wait' && !input.steer) {
    setTimeout(() => console.log(JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'stale output' }], stop_reason: 'end_turn' },
    })), 5);
    return;
  }
  if (prompt === 'pause') {
    console.log(JSON.stringify({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [], stop_reason: 'pause_turn' },
    }));
  }
  console.log(JSON.stringify({
    type: 'assistant',
    parent_tool_use_id: 'nested-tool',
    message: {
      content: [{ type: 'text', text: 'nested response' }],
      stop_reason: 'end_turn',
    },
  }));
  console.log(JSON.stringify({
    type: 'assistant',
    parent_tool_use_id: null,
    message: {
      content: [{ type: 'text', text: prompt }],
      stop_reason: prompt === 'stop sequence' ? 'stop_sequence' : 'end_turn',
    },
    result: { prompt, content: input.message.content, steer: input.steer, processId: process.pid },
  }));
}
`);
});

const transports: AmpTransport[] = [];

function fixtureTransport(preserveCancelledProcess = true): AmpTransport {
  const transport = createCliTransport(process.execPath, [fixturePath], preserveCancelledProcess);
  transports.push(transport);
  return transport;
}

afterEach(() => {
  for (const transport of transports.splice(0)) transport.closeAll?.();
});

afterAll(async () => {
  await rm(fixtureDir, { recursive: true, force: true });
});

async function collect(stream: AsyncIterable<AmpStreamMessage>): Promise<AmpStreamMessage[]> {
  const messages: AmpStreamMessage[] = [];
  for await (const message of stream) messages.push(message);
  return messages;
}

describe('Amp transport', () => {
  it('waits in closeAll until the Amp process has exited', async () => {
    const slowExit = path.join(fixtureDir, 'fake-slow-exit.mjs');
    const exitedPath = path.join(fixtureDir, 'slow-exit-done');
    await writeFile(slowExit, `
import { writeFileSync } from 'node:fs';
process.stdin.resume();
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'T-01a03c00-e608-7007-8181-5c1cc56757be' }));
process.on('SIGTERM', () => setTimeout(() => {
  writeFileSync(process.env.EXITED_PATH, 'done');
  process.exit(0);
}, 200));
`);
    const transport = createCliTransport(process.execPath, [slowExit]);
    const controller = new AbortController();
    const stream = transport.execute({
      sessionId: 'S-slow-exit',
      prompt: 'wait',
      options: { cwd: fixtureDir, env: { EXITED_PATH: exitedPath } },
      signal: controller.signal,
    })[Symbol.asyncIterator]();
    expect((await stream.next()).value).toMatchObject({ type: 'system', subtype: 'init' });

    await transport.closeAll?.();

    expect(await readFile(exitedPath, 'utf8')).toBe('done');
    controller.abort();
  });

  it('accepts only durable Amp thread IDs', () => {
    expect(isAmpThreadId('T-01a03c00-e608-7007-8181-5c1cc56757be')).toBe(true);
    expect(isAmpThreadId('S-01a03c00-e608-7007-8181-5c1cc56757be')).toBe(false);
    expect(isAmpThreadId('T-test-thread')).toBe(false);
    expect(isAmpThreadId('T-01a03c00-e608-7007-8181-5c1cc56757be; rm -rf /')).toBe(false);
  });

  it('builds exact archive and unarchive arguments', () => {
    const threadId = 'T-01a03c00-e608-7007-8181-5c1cc56757be';

    expect(buildAmpArchiveArgs(threadId, true)).toEqual(['threads', 'archive', threadId]);
    expect(buildAmpArchiveArgs(threadId, false)).toEqual(['threads', 'archive', '--unarchive', threadId]);
    expect(() => buildAmpArchiveArgs('S-not-an-amp-thread', true)).toThrow('Invalid Amp thread ID');
  });

  it('archives and unarchives by invoking the configured Amp CLI directly', async () => {
    const argsPath = path.join(fixtureDir, 'archive-args.json');
    const lifecycleFixture = path.join(fixtureDir, 'fake-archive.mjs');
    const threadId = 'T-01a03c00-e608-7007-8181-5c1cc56757be';
    await writeFile(lifecycleFixture, `
import { writeFile } from 'node:fs/promises';
await writeFile(process.env.ARGS_PATH, JSON.stringify(process.argv.slice(2)));
`);

    await setAmpThreadArchived(threadId, true, {
      command: process.execPath,
      commandArgs: [lifecycleFixture],
      env: { ARGS_PATH: argsPath },
    });
    expect(JSON.parse(await Bun.file(argsPath).text())).toEqual([
      'threads',
      'archive',
      threadId,
    ]);

    await setAmpThreadArchived(threadId, false, {
      command: process.execPath,
      commandArgs: [lifecycleFixture],
      env: { ARGS_PATH: argsPath },
    });
    expect(JSON.parse(await Bun.file(argsPath).text())).toEqual([
      'threads',
      'archive',
      '--unarchive',
      threadId,
    ]);
  });

  it('renames a thread with the title after --, so a leading dash is not a flag', async () => {
    const argsPath = path.join(fixtureDir, 'rename-args.json');
    const lifecycleFixture = path.join(fixtureDir, 'fake-rename.mjs');
    const threadId = 'T-01a03c00-e608-7007-8181-5c1cc56757be';
    await writeFile(lifecycleFixture, `
import { writeFile } from 'node:fs/promises';
await writeFile(process.env.ARGS_PATH, JSON.stringify(process.argv.slice(2)));
`);

    expect(() => buildAmpRenameArgs('S-not-an-amp-thread', 'Title')).toThrow('Invalid Amp thread ID');
    await renameAmpThread(threadId, '-v release notes', {
      command: process.execPath,
      commandArgs: [lifecycleFixture],
      env: { ARGS_PATH: argsPath },
    });
    expect(JSON.parse(await Bun.file(argsPath).text())).toEqual([
      'threads',
      'rename',
      threadId,
      '--',
      '-v release notes',
    ]);
  });

  it('surfaces Amp CLI archive failures', async () => {
    const lifecycleFixture = path.join(fixtureDir, 'failing-archive.mjs');
    await writeFile(lifecycleFixture, `
console.error('archive fixture failure');
process.exit(3);
`);

    await expect(setAmpThreadArchived(
      'T-01a03c00-e608-7007-8181-5c1cc56757be',
      true,
      { command: process.execPath, commandArgs: [lifecycleFixture] },
    )).rejects.toThrow('Amp CLI process exited with code 3: archive fixture failure');
  });

  it('uses the CLI transport by default', () => {
    const originalTransport = process.env.AMP_ACP_TRANSPORT;
    delete process.env.AMP_ACP_TRANSPORT;
    try {
      expect(createAmpTransport().name).toBe('cli');
    } finally {
      if (originalTransport === undefined) {
        delete process.env.AMP_ACP_TRANSPORT;
      } else {
        process.env.AMP_ACP_TRANSPORT = originalTransport;
      }
    }
  });

  it('selects both supported transports', () => {
    expect(createAmpTransport('sdk').name).toBe('sdk');
    expect(createAmpTransport('cli').name).toBe('cli');
    expect(() => createAmpTransport('other')).toThrow('Unsupported AMP_ACP_TRANSPORT: other');
  });

  it('builds arguments for a new CLI thread', () => {
    expect(buildAmpCliArgs(baseOptions)).toEqual([
      '--execute',
      '--stream-json',
      '--stream-json-input',
      '--no-archive-after-execute',
      '--plugin-ready-timeout',
      '10',
    ]);
  });

  it('passes a configured plugin-ready timeout and omits it when disabled', () => {
    expect(buildAmpCliArgs({ ...baseOptions, pluginReadyTimeout: 25 })).toEqual([
      '--execute',
      '--stream-json',
      '--stream-json-input',
      '--no-archive-after-execute',
      '--plugin-ready-timeout',
      '25',
    ]);
    expect(buildAmpCliArgs({ ...baseOptions, pluginReadyTimeout: 0 })).toEqual([
      '--execute',
      '--stream-json',
      '--stream-json-input',
      '--no-archive-after-execute',
    ]);
  });

  it('resolves AMP_ACP_PLUGIN_READY_TIMEOUT safely', () => {
    expect(resolvePluginReadyTimeout(undefined)).toBe(10);
    expect(resolvePluginReadyTimeout('')).toBe(10);
    expect(resolvePluginReadyTimeout('0')).toBe(0);
    expect(resolvePluginReadyTimeout('25')).toBe(25);
    expect(resolvePluginReadyTimeout('300')).toBe(300);
    expect(resolvePluginReadyTimeout('999')).toBe(300);
    expect(resolvePluginReadyTimeout('-1')).toBe(10);
    expect(resolvePluginReadyTimeout('nope')).toBe(10);
  });

  it('passes a new thread title through --title to the CLI and SDK', () => {
    expect(buildAmpCliArgs({ ...baseOptions, title: 'Fix the login bug' })).toEqual([
      '--execute',
      '--stream-json',
      '--stream-json-input',
      '--no-archive-after-execute',
      '--title',
      'Fix the login bug',
      '--plugin-ready-timeout',
      '10',
    ]);
    expect(buildAmpSdkOptions({ ...baseOptions, title: 'Fix the login bug' })).toMatchObject({
      title: 'Fix the login bug',
    });
    expect(buildAmpSdkOptions(baseOptions)).not.toHaveProperty('title');
  });

  it('passes speed, labels, visibility, and Space for a new thread', () => {
    expect(buildAmpCliArgs({
      ...baseOptions,
      speed: 'fast',
      labels: ['one', 'two'],
      visibility: 'workspace',
      space: 'space-123',
    })).toEqual([
      '--execute',
      '--stream-json',
      '--stream-json-input',
      '--no-archive-after-execute',
      '--features',
      'fast',
      '--visibility',
      'workspace',
      '--label',
      'one',
      '--label',
      'two',
      '--space',
      'space-123',
      '--plugin-ready-timeout',
      '10',
    ]);
  });

  it('passes Orb sizing, provider, and Chrome profile options', () => {
    expect(buildAmpCliArgs({
      ...baseOptions,
      executor: 'orb',
      project: 'acme/widgets',
      orbSize: 'a1.small',
      orbProvider: 'builtin',
      orbProfile: 'Default',
    })).toEqual([
      '--execute',
      '--stream-json',
      '--orb-execute',
      '--project',
      'acme/widgets',
      '--no-archive-after-execute',
      '--orb-size',
      'a1.small',
      '--orb-provider',
      'builtin',
      '--profile',
      'Default',
      '--plugin-ready-timeout',
      '10',
    ]);
  });

  it('passes Runner execution options and SDK metadata', () => {
    expect(buildAmpCliArgs({
      ...baseOptions,
      runnerId: 'runner-1',
      runnerDir: '/work',
    })).toEqual([
      '--execute',
      '--stream-json',
      '--executor',
      'runner:runner-1',
      '--no-archive-after-execute',
      '--runner-dir',
      '/work',
      '--plugin-ready-timeout',
      '10',
    ]);
    expect(buildAmpSdkOptions({
      ...baseOptions,
      labels: ['one'],
      visibility: 'private',
      runnerId: 'runner-1',
      runnerDir: '/work',
    })).toMatchObject({
      labels: ['one'],
      visibility: 'private',
      executor: 'runner',
      runnerId: 'runner-1',
      runnerDir: '/work',
    });
  });

  it('does not send creation-only options when continuing a thread', () => {
    const args = buildAmpCliArgs({
      ...baseOptions,
      continue: 'T-123',
      speed: 'plaid',
      labels: ['one'],
      visibility: 'private',
      space: 'space-123',
      runnerId: 'runner-1',
      runnerDir: '/work',
    });
    expect(args).not.toContain('--features');
    expect(args).not.toContain('--label');
    expect(args).not.toContain('--visibility');
    expect(args).not.toContain('--space');
    expect(args).not.toContain('--executor');
    expect(args).not.toContain('--runner-dir');
  });

  it('passes a selected model through --model, not --mode or --features', () => {
    expect(buildAmpCliArgs({
      ...baseOptions,
      model: 'anthropic/claude-opus-5-5',
    })).toEqual([
      '--execute',
      '--stream-json',
      '--stream-json-input',
      '--no-archive-after-execute',
      '--model',
      'anthropic/claude-opus-5-5',
      '--plugin-ready-timeout',
      '10',
    ]);
  });

  it('passes an agent mode through --mode to the CLI and SDK', () => {
    expect(buildAmpCliArgs({ ...baseOptions, agentMode: 'acp-flash' })).toEqual([
      '--execute',
      '--stream-json',
      '--stream-json-input',
      '--no-archive-after-execute',
      '--mode',
      'acp-flash',
      '--plugin-ready-timeout',
      '10',
    ]);
    expect(buildAmpSdkOptions({ ...baseOptions, agentMode: 'acp-flash' })).toMatchObject({
      mode: 'acp-flash',
      noArchiveAfterExecute: true,
    });
  });

  it('keeps model selection separate from effort and streams thinking', () => {
    expect(buildAmpCliArgs({
      ...baseOptions,
      model: 'anthropic/claude-opus-5-5',
      effort: 'high',
      thinking: true,
    })).toEqual([
      '--execute',
      '--stream-json-thinking',
      '--stream-json-input',
      '--no-archive-after-execute',
      '--model',
      'anthropic/claude-opus-5-5',
      '--effort',
      'high',
      '--plugin-ready-timeout',
      '10',
    ]);
    expect(buildAmpSdkOptions({
      ...baseOptions,
      effort: 'xhigh',
      thinking: true,
    })).toMatchObject({
      thinking: true,
      noArchiveAfterExecute: true,
    });
    // SDK-only turns retain the existing default-effort behavior.
    expect(buildAmpSdkOptions({
      ...baseOptions,
      effort: 'xhigh',
    })).not.toHaveProperty('effort');
  });

  it('omits model and effort when continuing a thread, which Amp rejects', () => {
    const args = buildAmpCliArgs({
      ...baseOptions,
      model: 'anthropic/claude-opus-5-5',
      effort: 'high',
      continue: 'T-123',
    });
    expect(args.slice(0, 3)).toEqual(['threads', 'continue', 'T-123']);
    expect(args).not.toContain('--model');
    expect(args).not.toContain('--effort');
  });

  it('passes Orb execution options through to the SDK', () => {
    expect(buildAmpSdkOptions({
      ...baseOptions,
      executor: 'orb',
      project: 'acme/widgets',
    })).toMatchObject({
      executor: 'orb',
      project: 'acme/widgets',
    });
  });

  it.each(['local', 'orb'] as const)('honors SDK model selection via the %s CLI route', async (executor) => {
    const modelFixture = path.join(fixtureDir, `model-${executor}.mjs`);
    await writeFile(modelFixture, `#!${process.execPath}
const args = process.argv.slice(2);
const reply = (prompt) => {
  console.log(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: prompt }] } }));
  console.log(JSON.stringify({ type: 'assistant', message: {
    content: [{ type: 'text', text: JSON.stringify({ args, prompt }) }], stop_reason: 'end_turn'
  } }));
};
if (args.includes('--orb-execute')) {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  reply(prompt);
} else {
  const { createInterface } = await import('node:readline');
  createInterface({ input: process.stdin }).on('line', line => reply(JSON.parse(line).message.content[0].text));
}
`, { mode: 0o700 });
    const originalCliPath = process.env.AMP_CLI_PATH;
    process.env.AMP_CLI_PATH = modelFixture;
    try {
      const messages = await collect(createAmpTransport('sdk').execute({
        sessionId: `sdk-model-${executor}`,
        prompt: 'use the selected model',
        options: {
          cwd: fixtureDir,
          executor,
          model: 'openai/gpt-6-sol',
          continue: 'T-01234567-89ab-cdef-0123-456789abcdef',
        },
        signal: new AbortController().signal,
      }));
      const response = messages.at(-1)?.message?.content as { type: string; text: string }[];
      const result = JSON.parse(response[0]!.text);
      expect(result.prompt).toBe('use the selected model');
      expect(result.args).toEqual([
        'threads', 'continue', 'T-01234567-89ab-cdef-0123-456789abcdef',
        '--execute', '--stream-json',
        executor === 'orb' ? '--orb-execute' : '--stream-json-input',
        // The thread already pins its model; Amp rejects --model on continue.
        '--no-archive-after-execute',
        '--plugin-ready-timeout', '10',
      ]);
    } finally {
      if (originalCliPath === undefined) delete process.env.AMP_CLI_PATH;
      else process.env.AMP_CLI_PATH = originalCliPath;
    }
  });

  it('routes SDK turns through the CLI when the plugin-ready wait is enabled', async () => {
    const sdkFixture = path.join(fixtureDir, 'sdk-plugin-timeout.mjs');
    await writeFile(sdkFixture, `#!${process.execPath}
const args = process.argv.slice(2);
const reply = (prompt) => {
  console.log(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: prompt }] } }));
  console.log(JSON.stringify({ type: 'assistant', message: {
    content: [{ type: 'text', text: JSON.stringify({ args, prompt }) }], stop_reason: 'end_turn'
  } }));
};
const { createInterface } = await import('node:readline');
createInterface({ input: process.stdin }).on('line', line => reply(JSON.parse(line).message.content[0].text));
`, { mode: 0o700 });
    const originalCliPath = process.env.AMP_CLI_PATH;
    process.env.AMP_CLI_PATH = sdkFixture;
    try {
      const messages = await collect(createAmpTransport('sdk').execute({
        sessionId: 'sdk-plugin-timeout',
        prompt: 'wait for plugins',
        options: { cwd: fixtureDir, pluginReadyTimeout: 5 },
        signal: new AbortController().signal,
      }));
      const response = messages.at(-1)?.message?.content as { type: string; text: string }[];
      const result = JSON.parse(response[0]!.text);
      expect(result.prompt).toBe('wait for plugins');
      expect(result.args).toEqual([
        '--execute', '--stream-json', '--stream-json-input',
        '--no-archive-after-execute',
        '--plugin-ready-timeout', '5',
      ]);
    } finally {
      if (originalCliPath === undefined) delete process.env.AMP_CLI_PATH;
      else process.env.AMP_CLI_PATH = originalCliPath;
    }
  });

  it('builds arguments for continuing a specific CLI thread', () => {
    expect(buildAmpCliArgs({
      ...baseOptions,
      continue: 'T-test-thread',
      dangerouslyAllowAll: true,
      mcpConfig: { exa: { url: 'https://mcp.exa.ai/mcp' } },
    })).toEqual([
      'threads',
      'continue',
      'T-test-thread',
      '--execute',
      '--stream-json',
      '--stream-json-input',
      '--no-archive-after-execute',
      '--dangerously-allow-all',
      '--mcp-config',
      '{"exa":{"url":"https://mcp.exa.ai/mcp"}}',
      '--plugin-ready-timeout',
      '10',
    ]);
  });

  it('continues the latest CLI thread when requested', () => {
    expect(buildAmpCliArgs({ ...baseOptions, continue: true }).slice(0, 4)).toEqual([
      'threads',
      'continue',
      '--last',
      '--execute',
    ]);
  });

  it('streams JSON messages from the CLI process', async () => {
    const controller = new AbortController();
    const transport = fixtureTransport();

    const messages = await collect(transport.execute({
      sessionId: 'session-stream',
      prompt: 'hello from ACP',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: controller.signal,
      steer: false,
    }));

    expect(messages).toEqual([
      expect.objectContaining({ type: 'system', subtype: 'init', session_id: 'T-cli-test' }),
      expect.objectContaining({ type: 'user' }),
      expect.objectContaining({ type: 'assistant', parent_tool_use_id: 'nested-tool' }),
      expect.objectContaining({
        type: 'assistant',
        parent_tool_use_id: null,
        result: expect.objectContaining({ prompt: 'hello from ACP', steer: false }),
      }),
    ]);
  });

  it('sends ordered image blocks as one JSON Lines user message', async () => {
    const content: AmpPromptContent[] = [
      { type: 'text', text: 'before' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } },
      { type: 'text', text: 'after' },
    ];

    const messages = await collect(fixtureTransport().execute({
      sessionId: 'session-image',
      prompt: 'beforeafter',
      content,
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
    }));

    expect(messages.at(-1)).toMatchObject({
      result: { prompt: 'beforeafter', content, steer: false },
    });
  });

  it('uploads every Orb image as a private attachment and cleans up on success, failure, and cancellation', async () => {
    const attachmentFixture = path.join(fixtureDir, 'attachments.mjs');
    await writeFile(attachmentFixture, `
import { readFile, stat } from 'node:fs/promises';
const args = process.argv.slice(2);
if (!args.includes('--orb-execute') || args.includes('--stream-json-input')) throw new Error('wrong remote input route');
const images = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--attach') {
    const file = args[++i];
    images.push({ file, data: (await readFile(file)).toString('base64'), mode: (await stat(file)).mode & 0o777 });
  }
}
let text = '';
for await (const chunk of process.stdin) text += chunk;
console.log(JSON.stringify({ type: 'user', message: { content: images } }));
if (text === 'fail') { console.error('upload failed'); process.exit(2); }
if (text === 'wait') await new Promise(resolve => setTimeout(resolve, 30000));
console.log(JSON.stringify({ type: 'result', is_error: false, result: text }));
`);
    const transport = createCliTransport(process.execPath, [attachmentFixture]);
    const content: AmpPromptContent[] = [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BAU=' } },
    ];
    for (const prompt of ['describe both', 'fail', 'wait']) {
      const messages: AmpStreamMessage[] = [];
      const controller = new AbortController();
      const stream = transport.execute({
        sessionId: `orb-${prompt}`,
        prompt,
        content,
        options: { ...baseOptions, cwd: fixtureDir, executor: 'orb' },
        signal: controller.signal,
      });
      const run = async () => {
        for await (const message of stream) messages.push(message);
      };
      if (prompt === 'fail') await expect(run()).rejects.toThrow('upload failed');
      else if (prompt === 'wait') {
        const iterator = stream[Symbol.asyncIterator]();
        messages.push((await iterator.next()).value!);
        controller.abort();
        await expect(iterator.next()).rejects.toThrow('aborted');
      } else await run();
      const images = messages[0]?.message?.content as { file: string; data: string; mode: number }[];
      expect(images.map(({ data }) => data)).toEqual(['AQID', 'BAU=']);
      expect(images.map(({ mode }) => mode)).toEqual([0o600, 0o600]);
      for (const image of images) await expect(access(path.dirname(image.file))).rejects.toThrow();
      if (prompt === 'describe both') expect(messages.at(-1)).toMatchObject({ result: prompt });
    }
  });

  it('continues streaming after an intermediate pause_turn', async () => {
    const transport = fixtureTransport();

    const messages = await collect(transport.execute({
      sessionId: 'session-pause',
      prompt: 'pause',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
      steer: false,
    }));

    expect(messages).toContainEqual(expect.objectContaining({
      type: 'assistant',
      message: expect.objectContaining({ stop_reason: 'pause_turn' }),
    }));
    expect(messages.at(-1)).toMatchObject({
      type: 'assistant',
      result: { prompt: 'pause' },
    });
  });

  it('finishes on other terminal stop reasons', async () => {
    const transport = fixtureTransport();

    const messages = await collect(transport.execute({
      sessionId: 'session-stop-sequence',
      prompt: 'stop sequence',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
      steer: false,
    }));

    expect(messages.at(-1)).toMatchObject({
      type: 'assistant',
      message: { stop_reason: 'stop_sequence' },
      result: { prompt: 'stop sequence' },
    });
  });

  it('includes CLI stderr when the process fails', async () => {
    const transport = fixtureTransport();

    await expect(collect(transport.execute({
      sessionId: 'session-fail',
      prompt: 'fail',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
      steer: false,
    }))).rejects.toThrow('Amp CLI process exited with code 2: fixture failure');
  });

  it('keeps the CLI process alive and writes steering input after cancellation', async () => {
    const controller = new AbortController();
    const transport = fixtureTransport();
    const iterator = transport.execute({
      sessionId: 'session-steer',
      prompt: 'wait',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: controller.signal,
      steer: false,
    })[Symbol.asyncIterator]();

    const initial = (await iterator.next()).value as AmpStreamMessage & { process_id: number };
    expect(initial.type).toBe('system');
    controller.abort();
    await expect(iterator.next()).rejects.toThrow('Amp CLI prompt was cancelled');
    await new Promise((resolve) => setTimeout(resolve, 20));

    const steered = await collect(transport.execute({
      sessionId: 'session-steer',
      prompt: 'wait',
      options: { ...baseOptions, cwd: fixtureDir, continue: 'T-cli-test' },
      signal: new AbortController().signal,
      steer: true,
    }));
    expect(steered).not.toContainEqual(expect.objectContaining({
      message: expect.objectContaining({
        content: [expect.objectContaining({ text: 'stale output' })],
      }),
    }));
    expect(steered.at(-1)).toMatchObject({
      type: 'assistant',
      result: {
        prompt: 'wait',
        steer: true,
        processId: initial.process_id,
      },
    });
  });

  it('delivers delayed initialization after steering an early cancellation', async () => {
    const controller = new AbortController();
    const transport = fixtureTransport();
    const iterator = transport.execute({
      sessionId: 'session-early-steer',
      prompt: 'early wait',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: controller.signal,
      steer: false,
    })[Symbol.asyncIterator]();

    const pending = iterator.next();
    await new Promise((resolve) => setTimeout(resolve, 1));
    controller.abort();
    await expect(pending).rejects.toThrow('Amp CLI prompt was cancelled');
    await new Promise((resolve) => setTimeout(resolve, 50));

    const steered = await collect(transport.execute({
      sessionId: 'session-early-steer',
      prompt: 'change direction',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
      steer: true,
    }));
    expect(steered).toContainEqual(expect.objectContaining({
      type: 'system',
      subtype: 'init',
      session_id: 'T-cli-test',
    }));
    expect(steered.at(-1)).toMatchObject({
      type: 'assistant',
      result: { prompt: 'change direction', steer: true },
    });
  });

  it('does not attribute a cancelled prompt response to a same-text replacement', async () => {
    const controller = new AbortController();
    const transport = fixtureTransport();
    const iterator = transport.execute({
      sessionId: 'session-repeat-steer',
      prompt: 'repeat',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: controller.signal,
      steer: false,
    })[Symbol.asyncIterator]();

    const initial = (await iterator.next()).value as AmpStreamMessage & { process_id: number };
    expect(initial).toMatchObject({ type: 'system', subtype: 'init' });
    controller.abort();
    await expect(iterator.next()).rejects.toThrow('Amp CLI prompt was cancelled');

    const steered = await collect(transport.execute({
      sessionId: 'session-repeat-steer',
      prompt: 'repeat',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
      steer: true,
    }));
    expect(steered).not.toContainEqual(expect.objectContaining({
      message: expect.objectContaining({
        content: [expect.objectContaining({ text: 'stale repeated output' })],
      }),
    }));
    expect(steered.at(-1)).toMatchObject({
      type: 'assistant',
      result: { prompt: 'repeat', steer: false },
    });
    const replacementInit = steered.find((message) => message.type === 'system') as
      | (AmpStreamMessage & { process_id: number })
      | undefined;
    expect(replacementInit?.process_id).not.toBe(initial.process_id);
  });

  it('terminates the CLI process on standard ACP cancellation', async () => {
    const controller = new AbortController();
    const transport = fixtureTransport(false);
    const iterator = transport.execute({
      sessionId: 'session-cancel',
      prompt: 'wait',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: controller.signal,
      steer: false,
    })[Symbol.asyncIterator]();

    const initial = (await iterator.next()).value as AmpStreamMessage & { process_id: number };
    controller.abort();
    await expect(iterator.next()).rejects.toThrow('Amp CLI prompt was cancelled');
    expect(() => process.kill(initial.process_id, 0)).toThrow();

    const restarted = await collect(transport.execute({
      sessionId: 'session-cancel',
      prompt: 'after cancel',
      options: { ...baseOptions, cwd: fixtureDir, continue: 'T-cli-test' },
      signal: new AbortController().signal,
      steer: true,
    }));
    const restartedInit = restarted.find((message) => message.type === 'system') as
      | (AmpStreamMessage & { process_id: number })
      | undefined;
    expect(restartedInit).toBeDefined();
    expect(restartedInit?.process_id).not.toBe(initial.process_id);
  });

  it('terminates a session with malformed output and starts a clean process next time', async () => {
    const transport = fixtureTransport();
    await expect(collect(transport.execute({
      sessionId: 'session-malformed',
      prompt: 'malformed',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
      steer: false,
    }))).rejects.toThrow('Failed to parse JSON response, raw line: not-json');

    const recovered = await collect(transport.execute({
      sessionId: 'session-malformed',
      prompt: 'recovered',
      options: { ...baseOptions, cwd: fixtureDir, continue: 'T-cli-test' },
      signal: new AbortController().signal,
      steer: false,
    }));
    expect(recovered).toContainEqual(expect.objectContaining({ type: 'system' }));
    expect(recovered.at(-1)).toMatchObject({
      type: 'assistant',
      result: { prompt: 'recovered' },
    });
  });
});

describe('isCompiledBinary', () => {
  it.each([
    ['file:///$bunfs/root/amp-acp', true],
    ['file:///B:/~BUN/root/amp-acp.exe', true],
    ['file:///usr/lib/node_modules/amp-acp/dist/index.js', false],
  ])('%s -> %p', (url, expected) => {
    expect(isCompiledBinary(url)).toBe(expected);
  });

  it('is false when running from source', () => {
    expect(isCompiledBinary()).toBe(false);
  });
});
