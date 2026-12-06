// Files imported `with { type: 'text' }`: esbuild inlines their contents as a string.
declare module '*.svg' {
  const text: string;
  export default text;
}
