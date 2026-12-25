import { act, useState } from "react";
import { afterEach, describe, expect, test } from "bun:test";
import { messagesIn } from "@/locales";
import {
  activeLocale,
  activeMessages,
  resetLocaleForTest,
  setLocaleForTest,
  useLocale,
  type LocaleSnapshot,
} from "@/lib/i18n";
import { click, render } from "./helpers/dom";

afterEach(async () => {
  await act(async () => {
    resetLocaleForTest();
  });
});

function LocaleProbe({ snapshots }: { snapshots: LocaleSnapshot[] }): React.JSX.Element {
  const snapshot = useLocale();
  snapshots.push(snapshot);
  const [clicks, setClicks] = useState(0);
  return (
    <button type="button" onClick={() => setClicks(clicks + 1)}>
      {snapshot.messages.shellMenuFile()} {snapshot.direction} {clicks}
    </button>
  );
}

describe("frontend locale store", () => {
  test("switches active locale with messagesIn output and html lang/dir", () => {
    setLocaleForTest("zh-Hans");
    expect(activeLocale()).toBe("zh-Hans");
    expect(document.documentElement.lang).toBe("zh-Hans");
    expect(document.documentElement.dir).toBe("ltr");
    expect(activeMessages().shellMenuFile()).toBe("文件");
    expect(activeMessages().shellQuitConfirmMessage(2)).toBe(
      messagesIn("zh-Hans").shellQuitConfirmMessage(2),
    );

    setLocaleForTest("en", "rtl");
    expect(activeLocale()).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(document.documentElement.dir).toBe("rtl");
    expect(activeMessages().shellMenuFile()).toBe("File");
    expect(activeMessages().shellQuitConfirmMessage(1)).toBe(
      "There is 1 task still in progress. Quitting will interrupt unsent locally queued tasks and any queued or running local media jobs, while tasks already sent remotely will resume on the next launch.",
    );
    expect(activeMessages().shellQuitConfirmMessage(3)).toBe(
      "There are 3 tasks still in progress. Quitting will interrupt unsent locally queued tasks and any queued or running local media jobs, while tasks already sent remotely will resume on the next launch.",
    );
    expect(activeMessages().shellQuitConfirmMessage(3)).toBe(
      messagesIn("en").shellQuitConfirmMessage(3),
    );
  });

  test("updates mounted subscribers and keeps snapshot references stable across renders", async () => {
    const snapshots: LocaleSnapshot[] = [];
    const view = await render(<LocaleProbe snapshots={snapshots} />);
    expect(snapshots).toHaveLength(1);
    const first = snapshots[0]!;
    expect(view.container.textContent).toContain(first.messages.shellMenuFile());

    await click(view.container.querySelector("button")!);
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]).toBe(first);

    await act(async () => {
      setLocaleForTest("zh-Hans", "ltr");
    });
    const changed = snapshots[snapshots.length - 1]!;
    expect(changed).not.toBe(first);
    expect(changed.locale).toBe("zh-Hans");
    expect(changed.messages).toBe(activeMessages());
    expect(view.container.querySelector("button")?.textContent).toContain("文件 ltr");
    expect(document.documentElement.lang).toBe("zh-Hans");

    const renderCount = snapshots.length;
    await act(async () => {
      setLocaleForTest("zh-Hans", "ltr");
    });
    expect(snapshots.length).toBe(renderCount);
    expect(activeMessages()).toBe(changed.messages);
    expect(activeLocale()).toBe("zh-Hans");
  });

  test("reset restores the initial locale snapshot and document attributes", () => {
    const initialLocale = activeLocale();
    const initialLang = document.documentElement.lang;
    const initialDir = document.documentElement.dir;
    setLocaleForTest("en", "rtl");
    expect(document.documentElement.lang).toBe("en");
    expect(document.documentElement.dir).toBe("rtl");

    resetLocaleForTest();
    expect(activeLocale()).toBe(initialLocale);
    expect(document.documentElement.lang).toBe(initialLang);
    expect(document.documentElement.dir).toBe(initialDir);
  });
});
