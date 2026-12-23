// A new event queue takes over what the one before it still holds. Not across tests.
afterEach(() => {
  try {
    require('../src/event-queue').EventQueue.latest = null;
  } catch {
    // This test replaced a module the queue needs.
  }
});
