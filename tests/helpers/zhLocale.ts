import { afterEach, beforeEach } from "bun:test";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";

export function useZhLocale(): void {
  beforeEach(() => {
    setLocaleForTest("zh-Hans");
  });
  afterEach(() => {
    resetLocaleForTest();
  });
}
