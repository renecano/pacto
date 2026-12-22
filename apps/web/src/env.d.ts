/// <reference types="next" />
/// <reference types="next/image-types/global" />

declare namespace NodeJS {
  interface ProcessEnv {
    /** Default server for the connect screen (e.g. the mock while running `next dev`). */
    readonly NEXT_PUBLIC_PACTO_SERVER?: string;
  }
}
