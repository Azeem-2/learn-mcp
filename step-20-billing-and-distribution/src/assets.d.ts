// Wrangler bundles .html and .md files as text.
declare module "*.html" {
  const text: string;
  export default text;
}

declare module "*.md" {
  const text: string;
  export default text;
}

declare module "*?raw" {
  const text: string;
  export default text;
}
