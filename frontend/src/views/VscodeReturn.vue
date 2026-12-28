<template>
    <BaseLayout>
        <template #content>
            <GropiusCard class="return-container text-center">
                <template v-if="address">
                    <p class="text-h6 my-4">Continue in VS Code</p>
                    <DefaultButton class="w-100 mb-4" :href="address">Open VS Code</DefaultButton>
                    <p class="text-medium-emphasis">You can close this tab when VS Code is signed in.</p>
                </template>
                <template v-else>
                    <p class="text-h6 my-4">VS Code cannot be reached from this page</p>
                    <p>Sign in with a code: choose <b>Use a code instead</b> in the notification of VS Code.</p>
                </template>
            </GropiusCard>
        </template>
    </BaseLayout>
</template>
<script setup lang="ts">
import { onMounted } from "vue";
import { useRoute, useRouter } from "vue-router";
import BaseLayout from "@/components/BaseLayout.vue";
import GropiusCard from "@/components/GropiusCard.vue";
import { vscodeReturnAddress } from "@/util/vscodeReturn";

const route = useRoute();
const router = useRouter();
const address = vscodeReturnAddress(route.query);

onMounted(async () => {
    // the code neither stays in the address bar nor in the history
    await router.replace({ name: "vscode" });
    if (address) {
        window.location.replace(address);
    }
});
</script>
<style scoped>
.return-container {
    max-width: 500px;
    margin-inline: auto;
}
</style>
