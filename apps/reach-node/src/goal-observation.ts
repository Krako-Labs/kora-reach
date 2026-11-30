export interface GoalObservation {
  state: "verified" | "blocked" | "pending" | "needs_user" | "failed";
  /** Fixed diagnostic from the adapter. Never include a response body, URL, credential or command. */
  code: string;
}
