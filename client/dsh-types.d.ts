/** Minimal DSH Client contracts for standalone compilation; runtime APIs are supplied by DSH. */
declare module '@deepseek-ai/dsh-client-runtime/client' {}
declare module '@deepseek-ai/dsh-client-ui-conversation/client' {}
declare module '@deepseek-ai/dsh-client-ui-slots' {
  export type PropsRuntime<K extends string> = Record<string, never>
}
