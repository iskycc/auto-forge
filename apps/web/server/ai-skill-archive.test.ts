import { expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { readAiSkillArchive } from "./ai-skill-archive";

const instructions =
  "---\nname: diagnose-cases\ndescription: >-\n  Review failures with checked evidence.\n  Match the operation and outcome.\nallowed-tools: Bash\n---\nSee references/notes/diagnostics.md.\n";

it.each(["", "diagnose-cases/"])(
  "imports a skill and preserves supporting ZIP paths from %j",
  async (root) => {
    const content = zipSync({
      [root + "SKILL.md"]: strToU8(instructions),
      [root + "references/notes/diagnostics.md"]: strToU8("Check the durable outcome.\n"),
      [root + "scripts/check.sh"]: strToU8("exit 0\n"),
      [root + "assets/example.bin"]: new Uint8Array([0, 1, 255]),
      "__MACOSX/._SKILL.md": new Uint8Array([0]),
    });
    const skill = await readAiSkillArchive(
      { fileName: "bundle.zip", content },
      new AbortController().signal,
    );
    expect(skill).toMatchObject({
      name: "diagnose-cases",
      description: "Review failures with checked evidence. Match the operation and outcome.",
      files: [
        { path: "SKILL.md", text: true },
        { path: "references/notes/diagnostics.md", text: true },
        { path: "scripts/check.sh", text: true },
        { path: "assets/example.bin", text: false },
      ],
    });
    expect(Buffer.from(skill.files[0]!.content).toString()).toBe(instructions);
  },
);

it("accepts directory-derived names and extra Claude metadata", async () => {
  const content = zipSync({
    "observations/SKILL.md": strToU8(
      "---\ndescription: Validate observations.\ndisable-model-invocation: true\n---\nCompare logs.",
    ),
  });
  const skill = await readAiSkillArchive(
    { fileName: "observations.zip", content },
    new AbortController().signal,
  );
  expect(skill.name).toBe("observations");
});

it.each([
  { path: "nested/directory/SKILL.md", message: "唯一的一级" },
  { path: "../outside.txt", message: "相对文件路径", main: true },
  { path: "C:outside.txt", message: "相对文件路径", main: true },
  { path: "references/link", message: "普通文件和目录", main: true, link: true },
])("rejects unsupported or unsafe ZIP entries at $path", async ({ path, message, main, link }) => {
  const content = zipSync({
    [path]: [strToU8(instructions), link ? { os: 3, attrs: 0xa1ff0000 } : {}],
    ...(main ? { "SKILL.md": strToU8(instructions) } : {}),
  });
  await expect(
    readAiSkillArchive({ fileName: "example.zip", content }, new AbortController().signal),
  ).rejects.toThrow(message);
});
