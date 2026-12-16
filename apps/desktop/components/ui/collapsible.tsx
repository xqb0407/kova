"use client";

import { Collapsible as CollapsiblePrimitive } from "@base-ui/react/collapsible";

function Collapsible({ ...props }: CollapsiblePrimitive.Root.Props) {
  return <CollapsiblePrimitive.Root data-slot="collapsible" {...props} />;
}

function CollapsibleTrigger({ ...props }: CollapsiblePrimitive.Trigger.Props) {
  return (
    <CollapsiblePrimitive.Trigger data-slot="collapsible-trigger" {...props} />
  );
}

function CollapsibleContent({ ...props }: CollapsiblePrimitive.Panel.Props) {
  return (
    <CollapsiblePrimitive.Panel
      data-slot="collapsible-content"
      // 稳定标记：上层可以改写 data-slot（工作块组是 tool-group-content、
      // 思考块是 reasoning-content），但折叠锁要按面板位置量「这段折叠
      // 还有多高」——data-slot 会被覆盖掉，这里给一个改不掉的标记。
      data-collapsible-panel=""
      {...props}
    />
  );
}

export { Collapsible, CollapsibleTrigger, CollapsibleContent };
