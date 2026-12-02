declare module '@deepseek-ai/dsh-llm' {
  export type MessageId = string & { readonly __brand?: 'MessageId' }
  export type ReasoningEffortId = string & { readonly __brand?: 'ReasoningEffortId' }

  export type FinishReason =
    | { readonly kind: 'stop' }
    | { readonly kind: 'max-tokens' }
    | { readonly kind: 'tool-calls' }
    | { readonly kind: string; readonly failure?: { readonly message?: string } }

  export type StreamChunk =
    | { readonly type: 'text-delta'; readonly text: string }
    | { readonly type: 'finish'; readonly reason: FinishReason }
    | { readonly type: 'reasoning-delta' | 'tool-call' | 'error' }

  export interface GenerateOptions {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: ReasoningEffortId
    readonly system?: string
    readonly messages: readonly {
      readonly id: MessageId
      readonly role: 'user' | 'assistant' | 'system'
      readonly content: readonly { readonly type: 'text'; readonly text: string }[]
      readonly source?: { readonly kind: string }
    }[]
    readonly maxTokens?: number
    readonly temperature?: number
    readonly signal?: AbortSignal
    readonly sessionId?: string
  }
}
