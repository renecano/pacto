export { createExtractor, GRAMMAR_FILES, MAX_SOURCE_BYTES } from './parser.js';
export type { Extractor, ExtractorOptions } from './parser.js';
export { hashText, languageForPath, normalize, extractFromTree } from './extract.js';
export type { ExtractedFile, ExtractedSymbol } from './extract.js';
export { analyzeFile, diffSymbols, prospectiveChanges } from './diff.js';
export type { FileAnalysis, FileVersions } from './diff.js';
