import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ConfigurationTextReferences } from "@/features/configuration/ConfigurationTextReferences";
import { SortableReferenceSlot } from "@/features/configuration/SortableReferenceSlot";
import { DraftReferenceSlotTracker } from "@/features/configuration/draftReferenceSlots";
import type { ReferenceSlot } from "@/mygo";

const linkLabel = 'aria-label="画布连线引用"';

function renderMediaSlot(slot: ReferenceSlot, kind: string) {
  return renderToStaticMarkup(
    <SortableReferenceSlot
      id="slot"
      number={1}
      slot={slot}
      kind={kind}
      suspended={false}
      readOnly={false}
      imageOrdinal={1}
      roles={["reference"]}
      roleKinds={{}}
      orderedImageMode={false}
      onRoleChange={() => {}}
      onRemove={() => {}}
    />,
  );
}

test.each([
  ["image", "图1"],
  ["video", "参考"],
  ["audio", "参考"],
])("shows the link inside a linked %s preview and the label below", (kind, label) => {
  const linked: ReferenceSlot = {
    kind: "node_reference",
    source_node_id: "source",
    asset_id: "shared-asset",
    role: "reference",
  };
  const [visual, caption] = renderMediaSlot(linked, kind).split(
    '</div><div class="reference-slot-caption">',
  );
  expect(visual).toContain('class="reference-slot-visual"');
  expect(visual).toContain(linkLabel);
  expect(visual).toContain('width="10" height="10"');
  expect(caption).toStartWith(`<span class="reference-slot-role-label">${label}</span></div>`);
  expect(caption).not.toContain(linkLabel);
  expect(caption).toContain('</div><button class="reference-slot-remove"');
});

test.each([
  ["local upload", "image", "图1"],
  ["project asset", "video", "参考"],
  ["library asset", "audio", "参考"],
])("renders only the label below a %s preview", (_source, kind, label) => {
  const independent: ReferenceSlot = {
    kind: "independent_asset",
    source_node_id: "",
    asset_id: "shared-asset",
    role: "reference",
  };
  const html = renderMediaSlot(independent, kind);
  expect(html).toContain('data-slot-asset="shared-asset"');
  expect(html).toContain(
    `</div><div class="reference-slot-caption"><span class="reference-slot-role-label">${label}</span></div>`,
  );
  expect(html).not.toContain(linkLabel);
});

test("shows the same link origin inside an upstream text capsule", () => {
  const slots = new DraftReferenceSlotTracker().resolve([
    {
      kind: "node_reference",
      source_node_id: "text-node",
      asset_id: "",
      role: "reference",
    },
  ]);
  const html = renderToStaticMarkup(
    <ConfigurationTextReferences slots={slots} sources={{}} readOnly={false} onRemove={() => {}} />,
  );
  expect(html).toContain(`class="configuration-text-pill"><b aria-hidden="true">T</b><span`);
  expect(html).toContain(linkLabel);
  expect(html).toContain('aria-label="断开文本引用"');
});
