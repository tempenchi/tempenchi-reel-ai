<script lang="ts">
  import type { EditPlanV2 } from "../shared/edit-plan-v2";
  import Inspector from "./Inspector.svelte";

  let { plan }: { plan: EditPlanV2 } = $props();
  let selectedItemId = $state("effect-one");
  let editError = $state("");
</script>

<button type="button" data-testid="select-transition" onclick={() => { selectedItemId = "transition-one"; editError = ""; }}>別アイテム</button>
<button type="button" data-testid="select-effect" onclick={() => { selectedItemId = "effect-one"; editError = ""; }}>エフェクトへ戻る</button>
<Inspector {plan} {selectedItemId} {editError} onEffectSettingsError={(message) => (editError = message)} />
