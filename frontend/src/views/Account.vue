<template>
    <BaseLayout>
        <template #content>
            <GropiusCard class="account-container">
                <v-card-title class="text-center mb-4">Account</v-card-title>

                <v-sheet
                    v-for="account in accounts"
                    :key="account.id"
                    rounded="lger"
                    color="surface-container-low"
                    class="py-2 my-3 d-flex align-center"
                >
                    <v-list-item
                        :title="account.strategyInstance.name"
                        :subtitle="account.description"
                        lines="one"
                        class="login-data w-100 pr-1 pl-3"
                    >
                        <template #append>
                            <IconButton :to="{ name: 'update', query: { id: account.id } }">
                                <v-icon icon="mdi-cog" />
                                <v-tooltip activator="parent">Settings</v-tooltip>
                            </IconButton>
                        </template>
                    </v-list-item>
                </v-sheet>

                <DefaultButton class="w-100 mt-4" @click="registerAdditional">Link Account</DefaultButton>

                <DefaultButton class="w-100 mt-4" @click="() => auth.logout('current')"> Logout</DefaultButton>

                <DefaultButton class="w-100 mt-4" variant="outlined" @click="() => auth.logout('everywhere')">
                    Logout Everywhere
                </DefaultButton>
            </GropiusCard>
        </template>
    </BaseLayout>
</template>
<script setup lang="ts">
import BaseLayout from "@/components/BaseLayout.vue";
import GropiusCard from "@/components/GropiusCard.vue";
import axios from "axios";
import type { StrategyInstance } from "./model";
import * as auth from "../util/auth";
import { asyncComputed } from "@vueuse/core";
import router from "@/router";

async function registerAdditional() {
    await auth.startLinkFlow();
    await router.push("register-additional");
}

const accounts = asyncComputed(async () => {
    return (
        await axios.get<{ id: string; strategyInstance: StrategyInstance; description: string }[]>(
            "/auth/api/login/user/self/login-data",
            await auth.loadAuthorizationHeader()
        )
    ).data;
});
</script>
<style scoped lang="scss">
@use "@/styles/breakpoints";

.account-container {
    max-width: 500px;
    margin-inline: auto;
}

// there is no tooltip with the whole name, so it has to be readable in the list
@media #{breakpoints.$mobile}, #{breakpoints.$phone} {
    .login-data :deep(.v-list-item-title),
    .login-data :deep(.v-list-item-subtitle) {
        display: block;
        white-space: normal;
        overflow-wrap: anywhere;
    }
}
</style>
