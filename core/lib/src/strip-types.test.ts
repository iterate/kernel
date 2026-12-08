import { expect, test } from "vitest";
import { NotErasableTypeScript, stripTypes, transpileJsx } from "./strip-types.ts";

test("stripTypes strips erasable TypeScript and still refuses JSX in .ts", async () => {
  const out = await stripTypes("export const add = (a: number, b: number): number => a + b;", "math.ts");
  expect(out).toContain("export const add = (a, b) => a + b;");
  await expect(stripTypes("export const App = () => <div />;", "app.ts")).rejects.toBeInstanceOf(
    NotErasableTypeScript,
  );
});

test("transpileJsx transforms .tsx and .jsx with automatic runtime and still enforces erasable TS", async () => {
  const tsx = [
    "type Props = { label: string };",
    "export function Button({ label }: Props) {",
    "  return <button className='primary'>{label}</button>;",
    "}",
  ].join("\n");
  const out = await transpileJsx(tsx, "view/button.tsx");
  expect(out).toContain('from "react/jsx-runtime"');
  expect(out).not.toContain("type Props");
  expect(out).toContain("'button'");

  const jsx = "export const Card = ({ title }) => <section><h2>{title}</h2></section>;";
  const jsxOut = await transpileJsx(jsx, "view/card.jsx");
  expect(jsxOut).toContain('from "react/jsx-runtime"');
  expect(jsxOut).toContain("'section'");

  await expect(
    transpileJsx("enum Mode { A, B }\nexport const X = () => <div>{Mode.A}</div>;", "bad.tsx"),
  ).rejects.toBeInstanceOf(NotErasableTypeScript);
});

test("transpileJsx with sourceAttr stamps data-source onto intrinsic elements only", async () => {
  const tsx = [
    "export function Demo(props: Record<string, unknown>) {",
    "  const note = '<div>not jsx</div>';",
    "  return (",
    "    <Card>",
    "      <div className='box'>",
    "        <span {...props}>{note}</span>",
    "        <p data-source='custom:1'>keep</p>",
    "        <br />",
    "      </div>",
    "    </Card>",
    "  );",
    "}",
  ].join("\n");
  const out = await transpileJsx(tsx, "view/demo.tsx", { sourceAttr: true });
  expect(out).toContain("'data-source': \"view/demo.tsx:5\"");
  expect(out).toContain("'data-source': \"view/demo.tsx:6\"");
  expect(out).toContain("'data-source': \"view/demo.tsx:8\"");
  expect(out).toContain("'data-source': \"custom:1\"");
  expect(out).not.toContain("view/demo.tsx:4");
  expect(out).not.toContain("view/demo.tsx:7");
  expect(out).toContain("<div>not jsx</div>");

  // Quotes or braces in filePath cannot inject JSX attributes
  const tricky = await transpileJsx(
    'export const X = () => <div>hi</div>;',
    'weird" onClick={evil}.tsx',
    { sourceAttr: true },
  );
  expect(tricky).toContain('\'data-source\': "weird\\" onClick={evil}.tsx:1"');
  expect(tricky).not.toContain("onClick:");
});
