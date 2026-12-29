<template>
    <BaseLayout>
        <template #content>
            <GropiusCard class="device-container">
                <v-sheet v-if="errorMessage" color="error-container" rounded="lger" class="pa-3 my-2" role="alert">
                    <v-icon icon="mdi-alert-circle-outline" size="x-large" />
                    {{ errorMessage }}
                </v-sheet>

                <template v-if="decision">
                    <p class="text-h6 text-center my-4">{{ decision == "approved" ? "Signed in" : "Rejected" }}</p>
                    <p class="text-center">
                        {{
                            decision == "approved"
                                ? "You can close this tab and go back to the program."
                                : "The program got no access to your account."
                        }}
                    </p>
                </template>

                <template v-else-if="request">
                    <p class="text-h6 text-center my-4">Sign in to {{ request.clientName }}?</p>
                    <p>
                        This gives <b>{{ request.clientName }}</b> access to your account <b>{{ request.username }}</b
                        >. It has to show this code:
                    </p>
                    <p class="user-code text-h4 text-center my-4">{{ request.userCode }}</p>
                    <v-sheet color="error-container" rounded="lger" class="pa-3 mb-4">
                        Only continue if you started this sign-in yourself just now. Somebody who sent you this link or
                        code would get access to your account.
                    </v-sheet>
                    <DefaultButton class="w-100 mb-4" :disabled="busy" @click="decide(true)">Sign In</DefaultButton>
                    <DefaultButton class="w-100" variant="outlined" :disabled="busy" @click="decide(false)">
                        Reject
                    </DefaultButton>
                </template>

                <v-form v-else @submit.prevent="lookUp">
                    <p class="text-h6 text-center my-4">Sign in with a code</p>
                    <v-text-field
                        v-model="userCode"
                        label="Code the program shows"
                        placeholder="XXXX-XXXX"
                        class="user-code"
                        autocapitalize="characters"
                        autocomplete="off"
                        autocorrect="off"
                        spellcheck="false"
                        autofocus
                    />
                    <DefaultButton type="submit" class="w-100" :disabled="busy || !userCode.trim()">
                        Continue
                    </DefaultButton>
                </v-form>
            </GropiusCard>
        </template>
    </BaseLayout>
</template>
<script setup lang="ts">
import axios from "axios";
import { onMounted, ref } from "vue";
import { useRoute } from "vue-router";
import BaseLayout from "@/components/BaseLayout.vue";
import GropiusCard from "@/components/GropiusCard.vue";
import * as auth from "@/util/auth";

const route = useRoute();
const userCode = ref(route.query.user_code?.toString() ?? "");
const request = ref<auth.DeviceRequest>();
const decision = ref<"approved" | "rejected">();
const errorMessage = ref<string>();
const busy = ref(false);

async function lookUp() {
    await run(async () => {
        request.value = await auth.lookUpDevice(userCode.value);
    });
}

async function decide(approved: boolean) {
    await run(async () => {
        await auth.decideDevice(request.value!.userCode, approved);
        decision.value = approved ? "approved" : "rejected";
    });
}

/** After an error, the user starts again with the code */
async function run(action: () => Promise<void>) {
    busy.value = true;
    errorMessage.value = undefined;
    try {
        await action();
    } catch (error) {
        request.value = undefined;
        errorMessage.value = describe(error);
    } finally {
        busy.value = false;
    }
}

function describe(error: unknown): string {
    const response = axios.isAxiosError(error) ? error.response : undefined;
    switch (response?.status) {
        case 401:
            return "You are not logged in any more. Reload the page";
        case 404:
            return response.data.message;
        case 429:
            return "There were too many attempts. Wait a minute before you try again";
        default:
            return "The server did not answer properly. Try again";
    }
}

onMounted(() => {
    if (userCode.value) {
        lookUp();
    }
});
</script>
<style scoped>
.device-container {
    max-width: 500px;
    margin-inline: auto;
}

.user-code {
    font-family: monospace;
    letter-spacing: 0.1em;
}
</style>
