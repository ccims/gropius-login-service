<template>
    <div class="root h-100 w-100 d-flex flex-column">
        <div class="header d-flex align-center my-2 flex-shrink-0">
            <v-btn class="d-flex ml-2 ml-md-5" variant="text" icon size="small" href="/">
                <img src="@/assets/logo.svg" width="40" />
            </v-btn>
            <v-btn variant="text" class="px-1" min-width="0" rounded="lger" href="/">
                <span class="text-h6">Gropius</span>
            </v-btn>
            <v-spacer />
            <div class="mr-2 mr-md-5">
                <v-btn icon variant="tonal" size="small" @click="toggleDarkMode()">
                    <v-icon :icon="lightMode ? 'mdi-weather-sunny' : 'mdi-weather-night'" size="large" />
                    <v-tooltip activator="parent" location="bottom"> Toggle light/dark mode </v-tooltip>
                </v-btn>
            </div>
        </div>
        <div class="main d-flex flex-grow-1 mb-3">
            <div class="left-bar" />
            <v-sheet color="surface" class="content w-0 flex-grow-1" rounded="xl">
                <slot name="content"></slot>
            </v-sheet>
            <div class="right-bar" />
        </div>
        <div
            v-if="legalInformation?.length ?? 0 > 0"
            class="legal-information d-flex flex-wrap justify-end mr-3 mt-n2 mb-1"
        >
            <RouterLink
                v-for="info in legalInformation"
                :key="info.id"
                :to="{
                    name: 'legal-information',
                    params: { legalInformation: info.id }
                }"
                class="legal-link text-decoration-none text-medium-emphasis text-caption"
            >
                {{ info.label }}
            </RouterLink>
        </div>
    </div>
</template>
<script setup lang="ts">
import { withErrorMessage } from "@/util/withErrorMessage";
import { useLocalStorage } from "@vueuse/core";
import axios from "axios";
import { onMounted, ref } from "vue";
import { useTheme } from "vuetify";

interface LegalInformation {
    id: string;
    label: string;
}

const theme = useTheme();
const lightMode = useLocalStorage("gropiusFrontend__lightMode", true);

function toggleDarkMode() {
    lightMode.value = !lightMode.value;
    updateColorMode();
}

function updateColorMode() {
    theme.change(lightMode.value ? "light" : "dark");
}

updateColorMode();

const legalInformation = ref<LegalInformation[]>([]);

onMounted(async () => {
    legalInformation.value = await withErrorMessage(
        async () => (await axios.get(`/auth/api/internal/legal-information/`)).data.legalInformation
    );
});
</script>
<style scoped lang="scss">
@use "@/styles/settings.scss";
@use "@/styles/breakpoints";

.root {
    background: rgb(var(--v-theme-surface-container));
}

.left-bar,
.right-bar,
.side-bar-width {
    width: settings.$side-bar-width;
}

.left-bar,
.right-bar {
    height: 100%;
}

.text-ellipsis {
    max-width: 100%;
}

.main {
    height: 0;
}

.content {
    height: 100%;
    overflow: hidden auto;
}

.legal-information {
    gap: 0 12px;
}

@media #{breakpoints.$mobile}, #{breakpoints.$phone} {
    .root {
        padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom)
            env(safe-area-inset-left);
    }

    .left-bar,
    .right-bar {
        display: none;
    }

    .legal-link {
        // a line of text alone is too low to be touched reliably
        padding: 12px 4px;
    }
}

// a phone has no height to give away for a fixed header and footer, there the page scrolls as a whole
@media #{breakpoints.$phone} {
    .root {
        overflow: hidden auto;
    }

    .main {
        height: auto;
        flex-shrink: 0;
    }

    .content {
        height: auto;
        overflow: visible;
    }

    .legal-information {
        flex-shrink: 0;
    }
}
</style>
