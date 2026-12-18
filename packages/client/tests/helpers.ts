import type { ContentBlock, Runner } from '@agenticos/tessera-core';

export const TEST_TOKEN = 'client-test-token';
export const TEST_WORKSPACE = 'ws_client';
export const TEST_PRINCIPAL = 'user_client';
export const TEST_SESSION = 'session_client';

/**
 * Deterministic fake Runner shared by the in-process core and the service
 * backend in the equivalence test, so both sides produce identical output.
 */
export function createFakeRunner(): Runner {
  return {
    async run(request) {
      return {
        output: [
          { kind: 'text', text: `analysis result: answer is 42 for ${request.artifacts.length} artifact(s)` },
          {
            kind: 'data',
            value: { answer: 42, artifacts: request.artifacts.length, code: request.code },
          },
        ],
        value: { answer: 42, artifacts: request.artifacts.length },
      };
    },
  };
}

export function alphaContent(): ContentBlock[] {
  return [
    {
      kind: 'text',
      text: `Tessera equivalence alpha: the northwind invoice total is 420 CAD. ${'context filler '.repeat(120)}tail-marker-omega`,
    },
    { kind: 'data', value: { account: 'northwind', total: 420, currency: 'CAD' } },
    { kind: 'binary', mediaType: 'image/png', byteSize: 2048, name: 'chart.png' },
  ];
}
