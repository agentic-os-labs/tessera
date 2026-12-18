import { describe, expect, it } from 'vitest';
import {
  estimateSchemaTokens,
  measureToolSchemaCost,
  measureToolSchemaCosts,
  SCHEMA_COST_METHOD,
  schemaSurfaceJson,
} from '../src/schema-cost.js';

describe('tool schema cost measurement', () => {
  it('estimates tokens from UTF-8 bytes with ceil(bytes / 4)', () => {
    expect(SCHEMA_COST_METHOD).toBe('utf8-bytes-div-4');
    expect(estimateSchemaTokens(0)).toBe(0);
    expect(estimateSchemaTokens(1)).toBe(1);
    expect(estimateSchemaTokens(4)).toBe(1);
    expect(estimateSchemaTokens(5)).toBe(2);
    expect(estimateSchemaTokens(800)).toBe(200);
  });

  it('measures the projected model schema surface of one tool in chars and UTF-8 bytes', () => {
    const tool = {
      name: 'demo_tool',
      description: 'A demo tool.',
      parameters: { type: 'object', properties: { text: { type: 'string', description: 'Text.' } } },
    };
    const expectedText = JSON.stringify({
      name: 'demo_tool',
      description: 'A demo tool.',
      parameters: tool.parameters,
    });
    expect(schemaSurfaceJson(tool)).toBe(expectedText);
    const cost = measureToolSchemaCost(tool);
    expect(cost).toEqual({
      name: 'demo_tool',
      chars: expectedText.length,
      bytes: Buffer.byteLength(expectedText, 'utf8'),
      estimatedTokens: Math.ceil(Buffer.byteLength(expectedText, 'utf8') / 4),
    });
  });

  it('counts multibyte characters by UTF-8 bytes rather than UTF-16 code units', () => {
    const tool = { name: 'unicode_tool', description: '描述 — 説明', parameters: { type: 'object' } };
    const text = schemaSurfaceJson(tool);
    const cost = measureToolSchemaCost(tool);
    expect(cost.chars).toBe(text.length);
    expect(cost.bytes).toBe(Buffer.byteLength(text, 'utf8'));
    expect(cost.bytes).toBeGreaterThan(cost.chars);
    expect(cost.estimatedTokens).toBe(Math.ceil(cost.bytes / 4));
  });

  it('totals multiple tools and tolerates missing descriptions/parameters', () => {
    const tools = [
      { name: 'a', description: 'first', parameters: { type: 'object', properties: {} } },
      { name: 'b' },
    ];
    const measured = measureToolSchemaCosts(tools);
    expect(measured.estimateMethod).toBe('utf8-bytes-div-4');
    expect(measured.tools.map((entry) => entry.name)).toEqual(['a', 'b']);
    expect(measured.totalChars).toBe(measured.tools.reduce((total, entry) => total + entry.chars, 0));
    expect(measured.totalBytes).toBe(measured.tools.reduce((total, entry) => total + entry.bytes, 0));
    expect(measured.totalEstimatedTokens).toBe(Math.ceil(measured.totalBytes / 4));
    const bare = measureToolSchemaCost({ name: 'b' });
    expect(bare.chars).toBe(JSON.stringify({ name: 'b', description: '', parameters: {} }).length);
    expect(measureToolSchemaCosts([])).toMatchObject({
      tools: [],
      totalChars: 0,
      totalBytes: 0,
      totalEstimatedTokens: 0,
      estimateMethod: 'utf8-bytes-div-4',
    });
  });
});
