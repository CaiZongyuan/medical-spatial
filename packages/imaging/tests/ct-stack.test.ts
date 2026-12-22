import { expect, it } from "vitest";
import { createCtStack } from "../src/ct-stack.js";

it("reformats a non-square head-first stack with the superior row first", () => {
  const stack = createCtStack(
    new Int16Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
    [3, 2, 2],
    [0.5, 1, 2],
  );
  const coronal = stack.slice("coronal", 1);
  expect([...coronal.pixels]).toEqual([4, 5, 6, 10, 11, 12]);
  expect(coronal.aspect).toBe(1.5 / 4);
  expect([...stack.slice("sagittal", 1).pixels]).toEqual([2, 5, 8, 11]);
  expect(() => stack.slice("axial", 2)).toThrow();
  expect(() =>
    createCtStack(new Int16Array(4), [3, 2, 2], [1, 1, 1]),
  ).toThrow();
});

it("builds only exposed faces with physical scale and descending slice direction", () => {
  const stack = createCtStack(
    new Int16Array([600, 600, 0, 0]),
    [2, 1, 2],
    [0.5, 1, 2],
  );
  const mesh = stack.reconstruct(300);
  expect(mesh.indices.length / 3).toBe(20);
  expect(Math.min(...mesh.vertices.filter((_, i) => i % 3 === 2))).toBe(-1);
  expect(Math.max(...mesh.vertices.filter((_, i) => i % 3 === 0))).toBe(0.75);
  expect(stack.reconstruct(800).indices.length).toBe(0);
});
