// 与后端 utf8.RuneCountInString 对齐：按 Unicode 码点而非 UTF-16 代码单元计数
export function countUnicodeCodePoints(value: string): number {
  let count = 0;
  for (let index = 0; index < value.length;) {
    const codePoint = value.codePointAt(index);
    index += codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
    count += 1;
  }
  return count;
}
