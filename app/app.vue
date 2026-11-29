<template>
  <GlobalProvider>
    <div id="app-shell">
      <SiteNav />
      <SiteHeader
        v-if="
          !incidentId &&
          !isHistory &&
          siteLoaded &&
          statusStore.loginStatus &&
          statusStore.siteData
        "
      />
      <!-- 主内容 -->
      <main v-if="siteLoaded" id="main">
        <!-- 密码验证 -->
        <SiteLogin v-if="!statusStore.loginStatus" />
        <!-- 故障详情 -->
        <IncidentDetail v-else-if="incidentId" :incident-id="incidentId" />
        <!-- 历史事件 -->
        <IncidentHistory v-else-if="isHistory" />
        <!-- 站点状态 -->
        <SiteCards v-else />
      </main>
      <SiteFooter />
      <!-- 回到顶部 -->
      <n-back-top :visibility-height="400" />
    </div>
  </GlobalProvider>
</template>

<script setup lang="ts">
import IncidentDetail from "~/components/IncidentDetail.vue";
import IncidentHistory from "~/components/IncidentHistory.vue";
import { useAppRoute } from "~/composables/useAppRoute";
import { getSiteData } from "~/utils/helper";

const config = useRuntimeConfig();
const statusStore = useStatusStore();
const { t, setLocale } = useI18n();
const { incidentId, isHistory, init: initRoute } = useAppRoute();

// 加载状态
const siteLoaded = ref<boolean>(false);

// 错误状态
const isErrorStatus = computed(
  () => statusStore.siteStatus === "error" || statusStore.siteStatus === "warn",
);

// 页面标题
useHead({
  title: computed(() => {
    const { siteTitle } = config.public;
    if (incidentId.value) return `${t("status.incidentTitle")} · ${siteTitle}`;
    if (isHistory.value) return `${t("status.historyTitle")} · ${siteTitle}`;
    const error = statusStore.siteData?.status?.error || 0;
    const unknown = statusStore.siteData?.status?.unknown || 0;
    return isErrorStatus.value
      ? `( ${error + unknown} ) ${siteTitle}`
      : siteTitle;
  }),
});

// 站点图标
useFavicon(
  computed(() => (isErrorStatus.value ? "/favicon-error.ico" : "/favicon.ico")),
);

// 验证状态
const checkSite = async () => {
  try {
    const result = await $fetch("/api/check", { method: "POST" });
    // 站点是否启用了密码
    statusStore.passwordRequired = result.passwordRequired ?? false;
    // 更改登录状态
    statusStore.loginStatus = result.code === 200;
  } catch (error) {
    console.error("error in checkSite", error);
  } finally {
    siteLoaded.value = true;
  }
};

// 更改站点语言
const setSiteLang = (lang: string) => {
  setLocale(lang);
  useHead({ htmlAttrs: { lang } });
};

// 语言更改
watch(() => statusStore.siteLang, setSiteLang);

onBeforeMount(checkSite);

// 页面重新可见 / 从 bfcache 恢复 / 窗口重新聚焦时，数据过旧则重新拉取
const refreshIfStale = () => {
  if (document.hidden || !statusStore.loginStatus) return;
  const timestamp = statusStore.siteData?.timestamp || 0;
  if (Date.now() - timestamp > 5 * 60 * 1000) {
    void getSiteData();
  }
};

const onVisibilityChange = () => {
  if (!document.hidden) refreshIfStale();
};

const onPageShow = (event: PageTransitionEvent) => {
  if (event.persisted) refreshIfStale();
};

const onFocus = () => {
  refreshIfStale();
};

onMounted(() => {
  setSiteLang(statusStore.siteLang);
  initRoute();
  window.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pageshow", onPageShow);
  window.addEventListener("focus", onFocus);
  window.addEventListener("online", refreshIfStale);
});

onBeforeUnmount(() => {
  window.removeEventListener("visibilitychange", onVisibilityChange);
  window.removeEventListener("pageshow", onPageShow);
  window.removeEventListener("focus", onFocus);
  window.removeEventListener("online", refreshIfStale);
});
</script>
