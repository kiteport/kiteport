import { afterEach, expect, it } from "@effect/vitest";

import { accessHintArgs } from "./setup.ts";

const streams = [process.stdin, process.stdout];
const before = streams.map((stream) => stream.isTTY);
afterEach(() => {
  for (const [index, stream] of streams.entries()) stream.isTTY = before[index]!;
});

it.each([
  { stdin: true, stdout: true, args: [] },
  { stdin: true, stdout: false, args: ["--lan"] },
  { stdin: false, stdout: true, args: ["--lan"] },
])(
  "names --lan where `kiteport up` cannot ask: stdin $stdin, stdout $stdout",
  ({ stdin, stdout, args }) => {
    process.stdin.isTTY = stdin;
    process.stdout.isTTY = stdout;
    expect(accessHintArgs()).toEqual(args);
  },
);
