import { verifyAppServerShadowCoverageFixture } from "../src/workbench/app-server-shadow-fixture";

const report = await verifyAppServerShadowCoverageFixture({
  execJsonlPath: requiredArgument("--exec-jsonl"),
  shadowJsonlPath: requiredArgument("--shadow-jsonl"),
});

console.log(JSON.stringify(report));

function requiredArgument(name: string): string {
  const index = Bun.argv.indexOf(name);
  const value = index >= 0 ? Bun.argv[index + 1] : undefined;
  if (!value) throw new Error(`Missing required argument: ${name}`);
  return value;
}
