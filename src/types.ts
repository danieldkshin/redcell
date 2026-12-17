export interface ExecResult { stdout: string; stderr: string; exit: number; timedOut: boolean }
export interface Executor {
  run(role: string, command: string, timeoutMs: number): Promise<ExecResult>;
  /** Stop every sandbox container. Used by the kill command. */
  killAll(): Promise<{ stopped: string[]; failed: string[] }>;
}
export interface Notifier { notify(title: string, message: string): void }
/** Sends an answer to the event's checker and returns the raw response. Event-specific; set at event start. */
export interface Submitter { submit(value: string): Promise<string> }

export class BrokerError extends Error {
  constructor(public code: string, message: string) { super(message); }
}
