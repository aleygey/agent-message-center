export class PluginTestHarness {
  constructor() {
    this.messages = [];
    this.events = [];
    this.sessions = [];
  }

  centerClient() {
    return {
      registerSession: async (session) => {
        const record = { id: `ses_test_${this.sessions.length + 1}`, ...session };
        this.sessions.push(record);
        return { session: record };
      },
      publishObservation: async (event) => {
        this.events.push(event);
        return { observation: event };
      },
      request: async (_path, options = {}) => {
        if (options.body) this.messages.push(options.body);
        return { accepted: true };
      },
    };
  }
}
