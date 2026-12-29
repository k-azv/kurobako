interface ImportMeta {
  readonly dir: string;
}

declare module "bun:test" {
  type TestCallback = () => void | Promise<void>;
  type TestOptions = number | { timeout?: number; retry?: number };

  interface EachFunction {
    <Col1, Col2>(
      cases: readonly (readonly [Col1, Col2])[],
    ): (label: string, fn: (arg1: Col1, arg2: Col2) => void | Promise<void>) => void;
    <Col1, Col2, Col3>(
      cases: readonly (readonly [Col1, Col2, Col3])[],
    ): (label: string, fn: (arg1: Col1, arg2: Col2, arg3: Col3) => void | Promise<void>) => void;
    <Col1, Col2, Col3, Col4>(
      cases: readonly (readonly [Col1, Col2, Col3, Col4])[],
    ): (
      label: string,
      fn: (arg1: Col1, arg2: Col2, arg3: Col3, arg4: Col4) => void | Promise<void>,
    ) => void;
    <Col1, Col2, Col3, Col4, Col5>(
      cases: readonly (readonly [Col1, Col2, Col3, Col4, Col5])[],
    ): (
      label: string,
      fn: (arg1: Col1, arg2: Col2, arg3: Col3, arg4: Col4, arg5: Col5) => void | Promise<void>,
    ) => void;
    <Row extends readonly unknown[]>(
      cases: readonly Row[],
    ): (label: string, fn: (...args: Row) => void | Promise<void>) => void;
    <Row>(cases: readonly Row[]): (label: string, fn: (row: Row) => void | Promise<void>) => void;
  }

  interface DescribeFunction {
    (label: string, fn: () => void): void;
    only: (label: string, fn: () => void) => void;
    skip: (label: string, fn: () => void) => void;
    todo: (label: string, fn?: () => void) => void;
    each: EachFunction;
  }

  interface TestFunction {
    (label: string, fn: TestCallback, options?: TestOptions): void;
    only: (label: string, fn: TestCallback, options?: TestOptions) => void;
    skip: (label: string, fn: TestCallback, options?: TestOptions) => void;
    todo: (label: string, fn?: TestCallback) => void;
    each: EachFunction;
  }

  export const describe: DescribeFunction;
  export const test: TestFunction;
  export const it: TestFunction;

  export function beforeAll(fn: TestCallback, timeout?: number): void;
  export function afterAll(fn: TestCallback, timeout?: number): void;
  export function beforeEach(fn: TestCallback, timeout?: number): void;
  export function afterEach(fn: TestCallback, timeout?: number): void;
  export function setDefaultTimeout(timeout: number): void;

  export interface MockResult<Return> {
    type: "return" | "throw";
    value: Return;
  }

  export interface MockState<Args extends unknown[], Return> {
    calls: Args[];
    results: MockResult<Return>[];
    instances: unknown[];
    lastCall?: Args;
  }

  export interface Mock<Args extends unknown[] = unknown[], Return = unknown> {
    (...args: Args): Return;
    mock: MockState<Args, Return>;
    mockImplementation(fn: (...args: Args) => Return): this;
    mockImplementationOnce(fn: (...args: Args) => Return): this;
    mockReturnValue(value: Return): this;
    mockReturnValueOnce(value: Return): this;
    mockResolvedValue(value: Awaited<Return>): this;
    mockResolvedValueOnce(value: Awaited<Return>): this;
    mockRejectedValue(reason?: unknown): this;
    mockRejectedValueOnce(reason?: unknown): this;
    mockClear(): this;
    mockReset(): this;
    mockRestore(): void;
  }

  export interface MockFactory {
    <Args extends unknown[] = unknown[], Return = unknown>(
      implementation?: (...args: Args) => Return,
    ): Mock<Args, Return>;
    module(specifier: string, factory: () => Record<string, unknown>): Promise<void> | void;
    restore(): void;
  }

  export const mock: MockFactory;

  export function spyOn<Target extends object, Key extends keyof Target>(
    target: Target,
    method: Key,
  ): Target[Key] extends (...args: infer Args) => infer Return
    ? Mock<Args, Return>
    : Mock<unknown[], unknown>;

  type ErrorMatcher = string | RegExp | Error | (new (...args: never[]) => Error);

  export interface BaseMatchers<Return> {
    toBe(expected: unknown): Return;
    toEqual(expected: unknown): Return;
    toStrictEqual(expected: unknown): Return;
    toBeNull(): Return;
    toBeUndefined(): Return;
    toBeDefined(): Return;
    toBeTruthy(): Return;
    toBeFalsy(): Return;
    toBeNaN(): Return;
    toBeGreaterThan(expected: number | bigint): Return;
    toBeGreaterThanOrEqual(expected: number | bigint): Return;
    toBeLessThan(expected: number | bigint): Return;
    toBeLessThanOrEqual(expected: number | bigint): Return;
    toBeCloseTo(expected: number, numDigits?: number): Return;
    toContain(expected: unknown): Return;
    toContainEqual(expected: unknown): Return;
    toHaveLength(expected: number): Return;
    toHaveProperty(keyPath: string | readonly string[], value?: unknown): Return;
    toMatch(expected: string | RegExp): Return;
    toMatchObject(expected: Record<string, unknown> | readonly unknown[]): Return;
    toStartWith(expected: string): Return;
    toEndWith(expected: string): Return;
    toBeInstanceOf(expected: abstract new (...args: never[]) => unknown): Return;
    toBeFunction(): Return;
    toThrow(expected?: ErrorMatcher): Return;
    toHaveBeenCalled(): Return;
    toHaveBeenCalledTimes(expected: number): Return;
    toHaveBeenCalledWith(...expected: unknown[]): Return;
    toHaveBeenLastCalledWith(...expected: unknown[]): Return;
    toHaveBeenNthCalledWith(nthCall: number, ...expected: unknown[]): Return;
    toHaveReturned(): Return;
    toHaveReturnedWith(expected: unknown): Return;
  }

  export interface AsyncMatchers extends BaseMatchers<Promise<void>> {
    readonly not: AsyncMatchers;
  }

  export interface Matchers extends BaseMatchers<void> {
    readonly not: Matchers;
    readonly resolves: AsyncMatchers;
    readonly rejects: AsyncMatchers;
  }

  export interface ExpectFunction {
    (actual: unknown): Matchers;
    any(constructor: unknown): unknown;
    anything(): unknown;
    arrayContaining(expected: readonly unknown[]): unknown;
    objectContaining(expected: Record<string, unknown>): unknown;
    stringContaining(expected: string): unknown;
    stringMatching(expected: string | RegExp): unknown;
  }

  export const expect: ExpectFunction;

  export const jest: {
    fn: MockFactory;
    spyOn: typeof spyOn;
    clearAllMocks(): void;
    restoreAllMocks(): void;
    resetAllMocks(): void;
    useFakeTimers(): void;
    useRealTimers(): void;
    setSystemTime(now?: number | Date): void;
    advanceTimersByTime(ms: number): void;
    runAllTimers(): void;
  };
}
