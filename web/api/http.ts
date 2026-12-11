// Draws the HTTP reference at /api/http.html from openapi.yaml, with Swagger
// UI. It runs under the game's own policy (backend/headers.ts), so "Try it
// out" can only reach this server.

declare const SwaggerUIBundle: (options: object) => unknown;

SwaggerUIBundle({
  url: '/api/openapi.yaml',
  dom_id: '#swagger-ui',
  deepLinking: true,
  // Only the description above: never one named in the page's address.
  queryConfigEnabled: false,
  // The default sends the description to a validator on another site.
  validatorUrl: null,
});
