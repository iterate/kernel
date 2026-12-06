// Sucrase's parser is no part of its public API, and its package ships the parser's types apart
// from the CommonJS modules. The CommonJS paths are the ones that both Node and the platform's
// bundle resolve, and they share one copy of the parser with `sucrase/dist/index.js`.
declare module "sucrase/dist/index.js" {
  export * from "sucrase/dist/types/index.js";
}
declare module "sucrase/dist/parser/index.js" {
  export * from "sucrase/dist/types/parser/index.js";
}
declare module "sucrase/dist/parser/tokenizer/types.js" {
  export * from "sucrase/dist/types/parser/tokenizer/types.js";
}
declare module "sucrase/dist/parser/tokenizer/keywords.js" {
  export * from "sucrase/dist/types/parser/tokenizer/keywords.js";
}
