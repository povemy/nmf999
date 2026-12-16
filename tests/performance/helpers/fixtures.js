// Fixtures loader — reads the DB-side-generated fixtures.json (created by
// tests/performance/fixtures/setup.ts with the same RUN_ID as the run).
export function loadFixtures() {
  return JSON.parse(open(__ENV.FIXTURES ?? "./fixtures.json"));
}
