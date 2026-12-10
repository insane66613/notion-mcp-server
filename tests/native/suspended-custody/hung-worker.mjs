// A synthetic process that may have received the request but returns no ACK.
// Cancellation must invalidate the exact native job without retrying a send.
process.stdin.on("data", () => {});