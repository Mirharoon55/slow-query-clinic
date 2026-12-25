// Runs the clinic engine away from the page, so a slow query never freezes it and can be stopped.
importScripts("../vendor/sql-wasm.js");

const engine = Promise.all([
  initSqlJs({ locateFile: (file) => new URL(`../vendor/${file}`, self.location.href).href }),
  import("./clinic-engine.js"),
]).then(([SQL, { ClinicEngine }]) => new ClinicEngine(SQL));

self.onmessage = async ({ data: { id, method, args } }) => {
  try {
    const clinic = await engine;
    self.postMessage({ id, result: clinic[method](...args) });
  } catch (error) {
    self.postMessage({ id, error: error.message });
  }
};
