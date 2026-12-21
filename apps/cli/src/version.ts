import pkg from '../package.json' with { type: 'json' };

/** Version of the `pacto-agents` package (bundled at build time). */
export const CLI_VERSION: string = pkg.version;
export const PACKAGE_NAME: string = pkg.name;
