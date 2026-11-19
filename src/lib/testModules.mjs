import { readFile } from "node:fs/promises";
import ts from "typescript";

let fixtureId = 0;

/** Load the real TypeScript state modules with an isolated native boundary. */
export async function loadModule(name, dependencies = {}, development = false) {
  const source = await readFile(new URL(name, import.meta.url), "utf8");
  const key = `__filterSyncFixture_${++fixtureId}`;
  globalThis[key] = dependencies;
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext },
  }).outputText
    .replace(/^import (.+) from ["'](.+)["'];$/gm, (_, bindings, path) => {
      if (!(path in dependencies)) throw new Error(`missing dependency ${path}`);
      return `const ${bindings} = globalThis[${JSON.stringify(key)}][${JSON.stringify(path)}];`;
    })
    .replaceAll("import.meta.env.DEV", String(development));
  try {
    return await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  } finally {
    delete globalThis[key];
  }
}

export function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
