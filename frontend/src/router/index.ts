// Composables
import { type RouteRecordRaw, createRouter, createWebHistory } from "vue-router";
import { requiresAuth } from "./navigationGuards";

const routes: RouteRecordRaw[] = [
    {
        path: "/login",
        name: "login",
        component: () => import("../views/Login.vue")
    },
    {
        path: "/prompt",
        name: "prompt",
        component: () => import("../views/Prompt.vue")
    },
    {
        path: "/register-additional",
        name: "register-additional",
        component: () => import("../views/Login.vue")
    },
    {
        path: "/register",
        name: "register",
        component: () => import("../views/Register.vue")
    },
    {
        path: "/account",
        name: "account",
        beforeEnter: requiresAuth,
        component: () => import("../views/Account.vue")
    },
    {
        path: "/update",
        name: "update",
        beforeEnter: requiresAuth,
        component: () => import("../views/Update.vue")
    },
    {
        path: "/device",
        name: "device",
        beforeEnter: requiresAuth,
        component: () => import("../views/DeviceLogin.vue")
    },
    {
        path: "/vscode",
        name: "vscode",
        component: () => import("../views/VscodeReturn.vue")
    },
    {
        path: "/debug",
        name: "debug",
        beforeEnter: requiresAuth,
        component: () => import("../views/Debug.vue")
    },
    {
        path: "/legal-information/:legalInformation",
        name: "legal-information",
        component: () => import("../views/LegalInformation.vue")
    }
];

const router = createRouter({
    history: createWebHistory("/auth/flow"),
    routes
});

export default router;
