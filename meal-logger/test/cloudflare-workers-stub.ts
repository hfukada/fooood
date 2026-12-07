// Tests run in Node (getPlatformProxy), where "cloudflare:workers" doesn't exist. The OAuth library only uses
// WorkerEntrypoint for an instanceof check, so an empty class is enough.
export class WorkerEntrypoint {}
