import { describe, expect, it, setSystemTime } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearShowAgentOptionsCache, discoverModels, parseShowAgentOptions } from './agent-models.js';

describe('parseShowAgentOptions', () => {
  it('parses the models array from amp plugins show-agent-options --json', () => {
    const output = JSON.stringify({
      models: [
        {
          id: 'anthropic/claude-opus-5-5',
          name: 'claude-opus-5-5',
          displayName: 'Claude Opus 5.5',
          capabilities: { reasoning: true, efforts: ['low', 'high', 'max'] },
        },
        { id: 'openai/gpt-6-sol', name: 'gpt-6-sol', displayName: 'GPT-6 Sol' },
        { id: 'acme/no-reasoning', displayName: 'No Reasoning', capabilities: { reasoning: false } },
        { id: 'moelove/deepseek-v4-flash', displayName: 'MoeLove DeepSeek V4 Flash', capabilities: { reasoning: true, efforts: [] } },
        { id: 'acme/reasoning-without-efforts', displayName: 'Reasoning', capabilities: { reasoning: true } },
      ],
      tools: [{ id: 'create_file' }],
    });
    expect(parseShowAgentOptions(output)).toEqual([
      { modelId: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'high', 'max'] },
      { modelId: 'openai/gpt-6-sol', name: 'GPT-6 Sol' },
      { modelId: 'acme/no-reasoning', name: 'No Reasoning', efforts: [] },
      { modelId: 'moelove/deepseek-v4-flash', name: 'MoeLove DeepSeek V4 Flash' },
      { modelId: 'acme/reasoning-without-efforts', name: 'Reasoning' },
    ]);
  });

  it('falls back to name and then the model id when displayName is missing', () => {
    const output = JSON.stringify({
      models: [
        { id: 'acme/model-a', name: 'Model A' },
        { id: 'acme/model-b' },
      ],
    });
    expect(parseShowAgentOptions(output)).toEqual([
      { modelId: 'acme/model-a', name: 'Model A' },
      { modelId: 'acme/model-b', name: 'acme/model-b' },
    ]);
  });

  it('accepts a top-level models array', () => {
    expect(parseShowAgentOptions(JSON.stringify([
      { id: 'acme/model', displayName: 'Model' },
    ]))).toEqual([{ modelId: 'acme/model', name: 'Model' }]);
  });

  it('ignores malformed entries and non-string ids', () => {
    const output = JSON.stringify({
      models: [
        null,
        'not-an-object',
        { displayName: 'Missing id' },
        { id: 42, displayName: 'Numeric id' },
        { id: '  acme/model  ', displayName: '  Model  ' },
      ],
    });
    expect(parseShowAgentOptions(output)).toEqual([
      { modelId: 'acme/model', name: 'Model' },
    ]);
  });

  it('keeps the first occurrence of a duplicate model id', () => {
    const output = JSON.stringify({
      models: [
        { id: 'acme/model', displayName: 'First' },
        { id: 'acme/model', displayName: 'Duplicate' },
      ],
    });
    expect(parseShowAgentOptions(output)).toEqual([
      { modelId: 'acme/model', name: 'First' },
    ]);
  });

  it('returns an empty list for malformed or unexpected output', () => {
    expect(parseShowAgentOptions('')).toEqual([]);
    expect(parseShowAgentOptions('Models\n  acme/model (Model)\n')).toEqual([]);
    expect(parseShowAgentOptions('{"models": "not-an-array"}')).toEqual([]);
    expect(parseShowAgentOptions('{"tools": []}')).toEqual([]);
  });
});

describe('discoverModels', () => {
  it('keeps the last valid catalog on transient failures, bounds retries and honors removals', () => {
    const dir = mkdtempSync(join(tmpdir(), 'amp-models-'));
    const command = join(dir, 'amp');
    const oldPath = process.env.AMP_CLI_PATH;
    const disabled = process.env.AMP_ACP_DISABLE_SHOW_AGENT_OPTIONS;
    const start = Date.now();
    const list = (seconds: number) => {
      setSystemTime(new Date(start + seconds * 1000));
      return discoverModels(dir).map(model => model.modelId);
    };
    const respond = (output: string) => writeFileSync(join(dir, 'response'), output);
    const calls = () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').length;
    try {
      writeFileSync(command, '#!/bin/sh\necho hit >> calls\ncat response\n', { mode: 0o700 });
      process.env.AMP_CLI_PATH = command;
      delete process.env.AMP_ACP_DISABLE_SHOW_AGENT_OPTIONS;
      expect(list(0)).toEqual([]);
      respond('[{"id":"vendor/first"}]');
      expect(list(1)).toEqual(['vendor/first']);
      rmSync(join(dir, 'response'));
      expect(list(61)).toEqual(['vendor/first']);
      respond('broken JSON');
      expect(list(90)).toEqual(['vendor/first']);
      expect(calls()).toBe(3);
      expect(list(91)).toEqual(['vendor/first']);
      expect(calls()).toBe(4);
      respond('{"models":[{"id":"vendor/next"}]}');
      expect(list(121)).toEqual(['vendor/next']);
      respond('{"models":[]}');
      expect(list(181)).toEqual([]);
      expect(calls()).toBe(6);
      rmSync(join(dir, 'response'));
      expect(list(182)).toEqual([]);
      expect(calls()).toBe(6);
      respond('[{"id":"vendor/final"}]');
      expect(list(241)).toEqual(['vendor/final']);
      respond('invalid');
      expect(list(540)).toEqual(['vendor/final']);
      expect(list(541)).toEqual([]);
    } finally {
      setSystemTime();
      clearShowAgentOptionsCache();
      if (oldPath === undefined) delete process.env.AMP_CLI_PATH;
      else process.env.AMP_CLI_PATH = oldPath;
      if (disabled === undefined) delete process.env.AMP_ACP_DISABLE_SHOW_AGENT_OPTIONS;
      else process.env.AMP_ACP_DISABLE_SHOW_AGENT_OPTIONS = disabled;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns an empty list when the CLI output is unavailable', () => {
    expect(discoverModels('/tmp', { showAgentOptions: () => null })).toEqual([]);
  });

  it('parses the overridden CLI output', () => {
    const models = discoverModels('/tmp', {
      showAgentOptions: () => JSON.stringify({
        models: [{ id: 'openai/gpt-6-sol', displayName: 'GPT-6 Sol' }],
      }),
    });
    expect(models).toEqual([{ modelId: 'openai/gpt-6-sol', name: 'GPT-6 Sol' }]);
  });
});
