/** A refused action (the live-lap unblock guard) answers 409 with
 *  {dropped:false, refused, note} and no `error` key — surface the guard's
 *  note instead of a bare "HTTP 409". */
export function actionError(body: any, status: number): string {
  return body?.error ?? body?.note ?? `HTTP ${status}`;
}
