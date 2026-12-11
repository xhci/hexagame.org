// Draws the WebSocket reference at /api/ from asyncapi.yaml. The build parses
// the description and writes it, ready for the viewer, into
// asyncapi-document.js (scripts/build.mjs), so the page parses nothing itself.

declare const AsyncApiStandalone: {
  render(props: { schema: string; config: object }, container: Element | null): void;
};
/** The parsed description, as the parser's `stringify` writes it. */
declare const asyncapiDocument: string;

AsyncApiStandalone.render(
  {
    schema: asyncapiDocument,
    config: {
      show: { sidebar: true, errors: true },
      sidebar: { showOperations: 'byOperationsTags' },
    },
  },
  document.getElementById('asyncapi'),
);
