// The skill files are bundled as plain text: Vite (used by `cf build` and by
// the tests) turns an import ending in "?raw" into the file's text.
declare module "*.md?raw" {
  const text: string;
  export default text;
}
