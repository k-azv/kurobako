import { afterEach, beforeEach } from "bun:test";
import { act } from "react";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";

export function useZhLocale(): void {
  beforeEach(() => {
    setLocaleForTest("zh-Hans");
  });
  afterEach(async () => {
    await act(async () => {
      resetLocaleForTest();
    });
  });
}
