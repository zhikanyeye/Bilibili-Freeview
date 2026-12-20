// ==UserScript==
// @name         Bilibili - 未登录自由看
// @namespace    https://bilibili.com/
// @version      6.0.2
// @description  B站观看增强：高清画质、完整只读评论、倍速、前进后退、防自动暂停和直播分区连续加载。
// @license      GPL-3.0
// @author       zhikanyeye
// @match        https://www.bilibili.com/*
// @match        https://bilibili.com/*
// @match        https://t.bilibili.com/*
// @match        https://space.bilibili.com/*
// @match        https://live.bilibili.com/*
// @match        https://search.bilibili.com/*
// @match        https://passport.bilibili.com/*
// @match        https://account.bilibili.com/*
// @match        https://message.bilibili.com/*
// @match        https://member.bilibili.com/*
// @match        https://pay.bilibili.com/*
// @match        https://big.bilibili.com/*
// @exclude      https://www.bilibili.com/correspond/*
// @exclude      https://bilibili.com/correspond/*
// @icon         https://i0.hdslb.com/bfs/static/jinkela/long/images/512.png
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @grant        GM_registerMenuCommand
// @run-at       document-start
// @noframes
// ==/UserScript==

(async function () {
  'use strict';

  // 最早保存原生 fetch，避免后续自劫持互相递归
  const nativePageFetch = (unsafeWindow.fetch || fetch).bind(unsafeWindow);

  /* ========== 0. 公共配置 ========== */
  const CONFIG = {
    QUALITY_CHECK_INTERVAL: 1500,
    PLAYER_CHECK_INTERVAL: 300,
    QUALITY_SWITCH_DELAY: 5000,
    BUTTON_CLICK_DELAY: 800,
    TOAST_CHECK_INTERVAL: 100,
    CLICK_TIMEOUT: 800,
    AUTO_RESUME_INTERVAL: 1200,
    // 客户端无限试用倒计时延长（约 3.47 天）
    TRIAL_TIMEOUT: 300000000,
    // 协议模式掉档检查间隔
    RE_UNLOCK_INTERVAL: 3000
  };

  const options = {
    preferQuality: GM_getValue('preferQuality', '1080'),
    isWaitUntilHighQualityLoaded: GM_getValue('isWaitUntilHighQualityLoaded', false),
    enableCommentUnlock: GM_getValue('enableCommentUnlock', true),
    enableLiveAreaUnlock: GM_getValue('enableLiveAreaUnlock', true),
    enableProtocolUnlock: GM_getValue('enableProtocolUnlock', true),  // false 时切换为客户端无限试用模式
    playbackRate: Number(GM_getValue('playbackRate', 1)) || 1,
    customPlaybackRate: Number(GM_getValue('customPlaybackRate', 1.5)) || 1.5,
    enablePlaybackRateControl: GM_getValue('enablePlaybackRateControl', true),
    seekBackwardSeconds: Math.max(1, Math.min(300, Math.round(Number(GM_getValue('seekBackwardSeconds', 10)) || 10))),
    seekForwardSeconds: Math.max(1, Math.min(300, Math.round(Number(GM_getValue('seekForwardSeconds', 15)) || 15))),
    holdPlaybackRate: Math.max(1, Math.min(16, Number(GM_getValue('holdPlaybackRate', 2)) || 2))
  };

  // 菜单需在其他模块之前注册，避免页面初始化异常或登录分支影响设置入口。
  installSettingsPanel();

  const PAGE_RE = {
    video: /^https:\/\/(?:www\.)?bilibili\.com\/(?:zh-Hans\/)?(?:s\/)?video\//,
    bangumi: /^https:\/\/(?:www\.)?bilibili\.com\/(?:zh-Hans\/)?bangumi\/play\//,
    dynamic: /^https:\/\/t\.bilibili\.com\/\d+/,
    opus: /^https:\/\/(?:www\.)?bilibili\.com\/(?:zh-Hans\/)?opus\/\d+/,
    space: /^https:\/\/space\.bilibili\.com\/\d+/,
    article: /^https:\/\/(?:www\.)?bilibili\.com\/(?:zh-Hans\/)?read\/(?:cv\d+|mobile\/\d+)/,
    festival: /^https:\/\/(?:www\.)?bilibili\.com\/(?:zh-Hans\/)?festival(?:\/|\?|$)/,
    list: /^https:\/\/(?:www\.)?bilibili\.com\/(?:zh-Hans\/)?list\//,
    live: /^https:\/\/live\.bilibili\.com\//
  };

  function isHomePage() {
    const host = location.hostname.toLowerCase();
    if (host !== 'www.bilibili.com' && host !== 'bilibili.com') return false;
    return /^\/(?:zh-Hans\/?)?(?:index\.html)?$/i.test(location.pathname);
  }

  function isPlaybackPage() {
    return PAGE_RE.video.test(location.href)
      || PAGE_RE.bangumi.test(location.href)
      || PAGE_RE.festival.test(location.href)
      || PAGE_RE.list.test(location.href);
  }

  function shouldUseNativeCommentUnlock() {
    return !!options.enableCommentUnlock;
  }

  const REAL_AUTH_HOSTS = new Set([
    'passport.bilibili.com',
    'message.bilibili.com',
    'account.bilibili.com',
    'member.bilibili.com',
    'pay.bilibili.com',
    'big.bilibili.com',
    'link.bilibili.com',
    'show.bilibili.com',
    'mall.bilibili.com'
  ]);
  const REAL_AUTH_PATH_PREFIXES = ['/history', '/watchlater', '/favlist', '/medialist/play/watchlater', '/account', '/pincenter', '/correspond'];

  function isRealAuthRequiredPage() {
    const host = location.hostname.toLowerCase();
    if (REAL_AUTH_HOSTS.has(host)) return true;
    return REAL_AUTH_PATH_PREFIXES.some(prefix => location.pathname.includes(prefix));
  }

  function shouldEnableGuestSessionSpoof() {
    if (isBilibiliLoggedIn() || isRealAuthRequiredPage()) return false;
    // 站点模拟登录层与播放器画质模式彻底解耦：
    // 无论协议级解锁还是客户端无限试用模式，全站统一保持模拟登录与原生评论区解锁；
    // 客户端无限试用模式下仅不介入 /x/player/wbi/v2（保留服务端 login_mid=0），播放器仍按未登录弹出并无限维持「试看30秒」。
    return true;
  }

  /* ========== 工具函数 ========== */
  function waitForElement(selector, timeout = 10000) {
    return new Promise((resolve, reject) => {
      const element = document.querySelector(selector);
      if (element) return resolve(element);

      const root = document.body || document.documentElement;
      if (!root) {
        reject(new Error(`等待元素失败: 无 document root`));
        return;
      }

      const observer = new MutationObserver((_mutations, obs) => {
        const el = document.querySelector(selector);
        if (el) {
          obs.disconnect();
          resolve(el);
        }
      });
      observer.observe(root, { childList: true, subtree: true });

      setTimeout(() => {
        observer.disconnect();
        reject(new Error(`等待元素超时: ${selector}`));
      }, timeout);
    });
  }

  // 延迟函数
  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function addStyle(css) {
    try {
      const style = GM_addStyle(css);
      if (style) return;
    } catch (error) {
      console.warn('[Bilibili脚本] 注入样式失败，等待页面就绪后重试:', error);
    }
    const mount = () => {
      const root = document.head || document.documentElement;
      if (!root) return;
      const style = document.createElement('style');
      style.textContent = css;
      root.appendChild(style);
    };
    if (document.head || document.documentElement) mount();
    else document.addEventListener('DOMContentLoaded', mount, { once: true });
  }

  function isBilibiliLoggedIn() {
    return document.cookie.includes('DedeUserID__ckMd5=') && /\S/.test(document.cookie.match(/DedeUserID__ckMd5=([^;]+)/)?.[1] || '');
  }

  // 注入伪造 DedeUserID 让服务端按登录态响应。ckMd5 带签名不可伪造，故 isBilibiliLoggedIn 校验它。
  let _fakeDedeUserId = '';
  function ensureFakeLoginCookie() {
    if (document.cookie.match(/DedeUserID__ckMd5=([^;]+)/)?.[1]) return;
    const currentUid = document.cookie.match(/(?:^|;\s*)DedeUserID=([^;]+)/)?.[1] || '';
    if (!_fakeDedeUserId) _fakeDedeUserId = currentUid || String(Math.floor(Math.random() * 1e10));
    if (currentUid !== _fakeDedeUserId) {
      document.cookie = `DedeUserID=${_fakeDedeUserId}; path=/; domain=.bilibili.com`;
    }
  }

  // 非播放页（如首页）清理未签名的伪造 DedeUserID，避免播放页切回主页时触发残缺登录态遮罩死循环
  function clearFakeLoginCookie() {
    if (isBilibiliLoggedIn()) return;
    if (/(?:^|;\s*)DedeUserID=/.test(document.cookie || '')) {
      document.cookie = 'DedeUserID=;expires=Thu, 01 Jan 1970 00:00:01 GMT;domain=.bilibili.com;path=/';
      document.cookie = 'DedeUserID=;expires=Thu, 01 Jan 1970 00:00:01 GMT;path=/';
    }
  }

  // 阻止 B 站动态注入 miniLogin.js（60 秒强制登录遮罩与播放阻断的重要源头）
  let miniLoginBlockerInstalled = false;
  function installMiniLoginScriptBlocker() {
    if (miniLoginBlockerInstalled || isBilibiliLoggedIn()) return;
    miniLoginBlockerInstalled = true;
    const isBlockedScript = (node) => {
      try {
        return node && node.tagName === 'SCRIPT' && typeof node.src === 'string' && /miniLogin/i.test(node.src);
      } catch (e) { return false; }
    };
    const patchProto = (proto) => {
      if (!proto || proto.__bfqMiniLoginPatched) return;
      proto.__bfqMiniLoginPatched = true;
      if (typeof proto.appendChild === 'function') {
        const originAppend = proto.appendChild;
        proto.appendChild = function (child) {
          if (isBlockedScript(child)) return child;
          return originAppend.call(this, child);
        };
      }
      if (typeof proto.insertBefore === 'function') {
        const originInsert = proto.insertBefore;
        proto.insertBefore = function (child, ref) {
          if (isBlockedScript(child)) return child;
          return originInsert.call(this, child, ref);
        };
      }
    };
    try { patchProto(unsafeWindow.Node?.prototype || (typeof Node !== 'undefined' ? Node.prototype : null)); } catch (e) {}
  }

  function isAnonymousFeedUrl(rawUrl) {
    if (!rawUrl) return false;
    return rawUrl.includes('top/feed/rcmd') || rawUrl.includes('index/top/rcmd');
  }

  // 屏蔽 B 站首页「检测到您的页面展示可能受到浏览器插件影响」提示条（预写当日已关闭标记 + CSS 兜底，不影响广告拦截器）
  function suppressAdblockTips() {
    try {
      const host = location.hostname.toLowerCase();
      if (host !== 'www.bilibili.com' && host !== 'bilibili.com') return;
      const now = new Date();
      const todayKey = `${now.getFullYear()}${now.getMonth() + 1}${now.getDate()}_1`;
      if (localStorage.getItem('IS_SHOW_TIP_TD') !== todayKey) {
        localStorage.setItem('IS_SHOW_TIP_TD', todayKey);
      }
      addStyle('.adblock-tips{display:none!important}');
    } catch (e) {}
  }

  // 首页推荐流匿名化（模拟登录态下不清理 fake DedeUserID、也不删 buvid3，改为 omit 凭证避免触发风控与遮罩）
  let rcmdGuardInstalled = false;
  function installRcmdLoginGuard() {
    if (rcmdGuardInstalled || isBilibiliLoggedIn()) return;
    rcmdGuardInstalled = true;
    if (!shouldEnableGuestSessionSpoof()) clearFakeLoginCookie();
    const originFetch = unsafeWindow.fetch?.bind(unsafeWindow);
    if (!originFetch) return;
    unsafeWindow.fetch = function(input, init) {
      const rawUrl = typeof input === 'string' ? input : (input?.url ?? '');
      if (rawUrl && isAnonymousFeedUrl(rawUrl)) {
        if (shouldEnableGuestSessionSpoof()) {
          if (typeof Request !== 'undefined' && input instanceof Request) {
            return originFetch(new Request(input, { credentials: 'omit' }), init);
          }
          return originFetch(input, { ...(init || {}), credentials: 'omit' });
        }
        clearFakeLoginCookie();
      }
      return originFetch(input, init);
    };
  }

  // 吞掉 SSR 写入的低质 __playinfo__，只接受 writePlayinfo 写入的高清数据
  let _playinfoCache = null;
  let _videoMaxQn = 0;
  let _actualPlayurlMaxQn = 0;
  let _refetchFailStreak = 0;
  let _dropWatchCapQn = 0;
  let _dropWatchLastCur = 0;
  let _dropWatchStuckStreak = 0;
  let _dropWatchFirstStuckAt = 0;
  let _manualQualityChoice = 0;
  let _playinfoWriteAllow = false;
  let _playinfoKey = ''; // aid_cid，避免 SPA 切视频串流
  let _videoGeneration = 0;
  let _forceQualityTimer = null;
  function resetQualityCapState() {
    _videoMaxQn = 0;
    _actualPlayurlMaxQn = 0;
    _refetchFailStreak = 0;
    _dropWatchCapQn = 0;
    _dropWatchLastCur = 0;
    _dropWatchStuckStreak = 0;
    _dropWatchFirstStuckAt = 0;
    _manualQualityChoice = 0;
  }

  function parseManualQualityFromItem(el) {
    if (!el) return null;
    const rawVal = el.dataset?.value ?? el.getAttribute?.('data-value') ?? el.dataset?.qn ?? el.getAttribute?.('data-qn');
    if (rawVal != null && rawVal !== '') {
      const n = Number(rawVal);
      if (Number.isFinite(n) && n >= 0) return n;
    }
    const text = (el.textContent || '').trim();
    if (!text) return null;
    if (/自动/.test(text)) return 0;
    if (/360\s*[pP]/.test(text)) return 16;
    if (/480\s*[pP]/.test(text)) return 32;
    if (/720\s*[pP]/.test(text)) return 64;
    if (/1080\s*[pP]/.test(text)) return 80;
    return null;
  }

  let manualQualityListenerInstalled = false;
  function installManualQualityListener() {
    if (manualQualityListenerInstalled || !isPlaybackPage() || isBilibiliLoggedIn()) return;
    manualQualityListenerInstalled = true;
    document.addEventListener('click', (e) => {
      try {
        if (e.isTrusted === false) return;
        const item = e.target?.closest?.('.bpx-player-ctrl-quality-menu-item, .squirtle-select-item');
        if (!item) return;
        const chosen = parseManualQualityFromItem(item);
        if (chosen == null) return;
        _manualQualityChoice = chosen;
        _dropWatchLastCur = 0;
        _dropWatchStuckStreak = 0;
        _dropWatchFirstStuckAt = 0;
        if (chosen === 0 || chosen > _dropWatchCapQn) _dropWatchCapQn = 0;
      } catch (err) {}
    }, true);
  }
  function clearPlayinfoSSR() {
    try {
      _playinfoCache = null;
      _playinfoKey = '';
      resetQualityCapState();
      Object.defineProperty(unsafeWindow, '__playinfo__', {
        get: () => _playinfoCache,
        set: (v) => { if (_playinfoWriteAllow) _playinfoCache = v; },
        configurable: true
      });
      const s = document.createElement('script');
      s.textContent = 'try { window.playurlSSRData = {}; } catch (e) {}';
      document.documentElement.appendChild(s);
      document.documentElement.removeChild(s);
    } catch (e) {
      try { unsafeWindow.__playinfo__ = null; } catch (e2) {}
    }
  }

  function getPlayurlRequestKey(rawUrl) {
    try {
      const u = new URL(rawUrl, location.href);
      const aid = u.searchParams.get('avid') || u.searchParams.get('aid') || '';
      const cid = u.searchParams.get('cid') || '';
      const bvid = u.searchParams.get('bvid') || '';
      const pgcId = u.searchParams.get('ep_id') || u.searchParams.get('season_id') || '';
      const mediaId = bvid || aid || pgcId;
      return mediaId || cid ? `${mediaId}_${cid}` : '';
    } catch (e) {
      return '';
    }
  }

  function isPlayurlRequestUrl(rawUrl) {
    if (!rawUrl) return false;
    return rawUrl.includes('/x/player/wbi/playurl')
      || rawUrl.includes('/x/player/playurl')
      || rawUrl.includes('/pgc/player/web/playurl')
      || rawUrl.includes('/pgc/player/web/v2/playurl');
  }

  function getUrlBvid() {
    try {
      return location.pathname.match(/BV[\w]+/i)?.[0] || '';
    } catch (e) {
      return '';
    }
  }

  function getUrlBangumiId() {
    try {
      return location.pathname.match(/\/bangumi\/play\/((?:ep|ss)\d+)/i)?.[1] || '';
    } catch (e) {
      return '';
    }
  }

  function getVideoIdsFromState() {
    try {
      const state = unsafeWindow.__INITIAL_STATE__ || {};
      const aid = String(state.aid || state.videoData?.aid || state.videoData?.id || state.epInfo?.aid || '');
      const cid = String(state.cid || state.videoData?.cid || state.player?.cid || state.epInfo?.cid || state.videoData?.pages?.[0]?.cid || '');
      const bvid = String(state.bvid || state.videoData?.bvid || state.epInfo?.bvid || '');
      return { aid, cid, bvid };
    } catch (e) {
      return { aid: '', cid: '', bvid: getUrlBvid() };
    }
  }

  function getCurrentVideoKey() {
    try {
      const { aid, cid, bvid } = getVideoIdsFromState();
      const urlBangumiId = getUrlBangumiId();
      if (urlBangumiId) return `${urlBangumiId}_${cid}`;
      const urlBvid = getUrlBvid();
      if (urlBvid && bvid && bvid.toUpperCase() !== urlBvid.toUpperCase()) {
        return `${urlBvid}_`;
      }
      if (aid || bvid || urlBvid || cid) return `${urlBvid || bvid || aid}_${cid}`;
    } catch (e) {}
    try {
      const bgm = getUrlBangumiId();
      if (bgm) return `${bgm}_`;
      const bv = getUrlBvid();
      return bv ? `${bv}_` : location.pathname;
    } catch (e) {
      return location.pathname;
    }
  }

  // 提取规范化播放媒体标识：忽略热门页标题跳转后的末尾斜杠补全（/video/BVxxx -> /video/BVxxx/）及播放 3~5 秒追加的 vd_source/spm_id_from 等追踪参数
  function getCanonicalPlaybackUrlKey(rawHref = location.href) {
    try {
      const u = new URL(rawHref, location.href);
      const cleanPath = (u.pathname
        .replace(/\/+$/, '')
        .replace(/^\/zh-Hans(?=\/|$)/i, '')
        .replace(/^\/s(?=\/video\/)/i, '') || '/');
      const bvid = (cleanPath.match(/\/(BV[\w]+)/i)?.[1] || u.searchParams.get('bvid') || '').toUpperCase();
      const avid = (cleanPath.match(/\/(av\d+)/i)?.[1]
        || (u.searchParams.get('aid') ? `av${u.searchParams.get('aid')}` : '')
        || (u.searchParams.get('avid') ? `av${u.searchParams.get('avid')}` : '')).toLowerCase();
      const pgcId = (cleanPath.match(/\/bangumi\/play\/((?:ep|ss)\d+)/i)?.[1]
        || (u.searchParams.get('ep_id') ? `ep${u.searchParams.get('ep_id')}` : '')
        || (u.searchParams.get('season_id') ? `ss${u.searchParams.get('season_id')}` : '')).toLowerCase();
      const oid = u.searchParams.get('oid') || '';
      const qCid = u.searchParams.get('cid') || '';
      const page = String(Math.max(1, Number(u.searchParams.get('p') || 1)));
      const mediaToken = bvid || pgcId || avid || cleanPath.toLowerCase();
      return `${mediaToken}|p=${page}|oid=${oid}|cid=${qCid}`;
    } catch (e) {
      return String(rawHref || '');
    }
  }

  // URL 中的 BV 已变且 state 尚未跟上时返回 true
  function isStateStaleForUrl() {
    try {
      const urlBv = getUrlBvid();
      if (!urlBv) return false;
      const { bvid, aid, cid } = getVideoIdsFromState();
      if (!bvid || bvid.toUpperCase() !== urlBv.toUpperCase()) return true;
      if (!cid && !aid) return true;
      return false;
    } catch (e) {
      return false;
    }
  }

  function waitForVideoStateReady(timeout = 5000, interval = 100) {
    return new Promise((resolve) => {
      const start = Date.now();
      const tick = () => {
        if (!isStateStaleForUrl()) {
          const ids = getVideoIdsFromState();
          if (ids.cid && (ids.aid || ids.bvid)) {
            resolve(ids);
            return;
          }
        }
        if (Date.now() - start >= timeout) {
          resolve(getVideoIdsFromState());
          return;
        }
        setTimeout(tick, interval);
      };
      tick();
    });
  }

  async function resolveCurrentVideoIds() {
    const urlBvid = getUrlBvid();
    const stateIds = getVideoIdsFromState();
    if (!urlBvid || (stateIds.bvid && stateIds.bvid.toUpperCase() === urlBvid.toUpperCase() && stateIds.cid)) {
      return stateIds;
    }

    try {
      const res = await nativePageFetch(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(urlBvid)}`, {
        credentials: 'include'
      });
      const json = await res.json();
      const data = json?.data;
      if (json?.code !== 0 || !data) return { aid: '', cid: '', bvid: urlBvid };
      const page = Math.max(1, Number(new URL(location.href).searchParams.get('p') || 1));
      const pageInfo = Array.isArray(data.pages) ? data.pages[page - 1] || data.pages[0] : null;
      return {
        aid: String(data.aid || ''),
        cid: String(pageInfo?.cid || data.cid || ''),
        bvid: String(data.bvid || urlBvid)
      };
    } catch (e) {
      return { aid: '', cid: '', bvid: urlBvid };
    }
  }

  // 同步 localStorage 默认画质，避免 SPA 切片后按 16/360 初始化
  function patchPlayerProfileQuality() {
    try {
      const qn = getEffectiveTargetQn();
      const key = 'bpx_player_profile';
      let profile = {};
      try { profile = JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch (e) { profile = {}; }
      if (!profile.media) profile.media = {};
      if (profile.media.quality !== qn || profile.media.qualityMark !== 'auto') {
        profile.media.quality = qn;
        profile.media.qualityMark = 'auto';
        localStorage.setItem(key, JSON.stringify(profile));
      }
    } catch (e) {}
  }

  // 切换画质时暂停播放（当用户开启“切换时暂停播放”选项时生效，协议模式与试用模式通用）
  let _qualitySwitchPauseActive = false;
  function pauseWhileSwitchingQuality(targetQn) {
    if (!options.isWaitUntilHighQualityLoaded || _qualitySwitchPauseActive) return false;
    const player = unsafeWindow.player;
    const media = player?.mediaElement?.() || document.querySelector('.bpx-player-container video, video');
    if (!media || media.paused || media.ended) return false;

    const cur = getCurrentPlayerQuality(player);
    if (cur != null && cur >= targetQn) return false;

    _qualitySwitchPauseActive = true;
    unsafeWindow.__BFQ_ALLOW_INTERNAL_PAUSE__?.();
    try { media.pause(); } catch (e) {
      _qualitySwitchPauseActive = false;
      return false;
    }

    let resumed = false;
    let checkTimer = null;
    let fallbackTimer = null;
    const resume = () => {
      if (resumed) return;
      resumed = true;
      _qualitySwitchPauseActive = false;
      if (checkTimer) clearInterval(checkTimer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      try { media.removeEventListener('loadeddata', onLoaded, true); } catch (e) {}
      if (media.isConnected && !media.ended && media.paused) {
        Promise.resolve(media.play()).catch(() => {});
      }
    };
    const isQualityReady = () => {
      const nowQ = getCurrentPlayerQuality(unsafeWindow.player);
      if (nowQ != null && nowQ >= targetQn) return true;
      if (getKnownQualityState() === 'high') return true;
      try {
        const toastTexts = document.querySelectorAll('.bpx-player-toast-text');
        if ([...toastTexts].some(el => /试用中|切换成功/.test(el.textContent || ''))) return true;
      } catch (e) {}
      return false;
    };
    const onLoaded = () => {
      if (isQualityReady()) resume();
    };
    try { media.addEventListener('loadeddata', onLoaded, true); } catch (e) {}
    checkTimer = setInterval(() => {
      if (isQualityReady()) resume();
    }, CONFIG.TOAST_CHECK_INTERVAL);
    fallbackTimer = setTimeout(resume, 6000);
    return true;
  }

  // 强制切到目标画质（协议级也走，避免卡在 480/360）
  function forcePlayerTargetQuality(reason = 'protocol') {
    try {
      const target = getEffectiveTargetQn();
      const player = unsafeWindow.player;
      if (!player) return false;

      const supported = getSupportedQualityValues(player);
      let qn = target;
      if (Array.isArray(supported) && supported.length) {
        if (supported.includes(target)) qn = target;
        else {
          const lower = supported.filter(q => q <= target);
          qn = lower.length ? Math.max(...lower) : Math.max(...supported);
        }
      }

      // 当前画质已达有效目标档时不再重复触碰播放器，避免卡顿或触发火狐自动暂停
      const cur = getCurrentPlayerQuality(player);
      if (cur != null && cur >= qn) return false;

      if (typeof player.requestQuality === 'function') {
        pauseWhileSwitchingQuality(qn);
        Promise.resolve(player.requestQuality(qn)).catch(() => {});
        return true;
      }
      if (typeof player.setQuality === 'function') {
        pauseWhileSwitchingQuality(qn);
        Promise.resolve(player.setQuality(qn)).catch(() => {});
        return true;
      }
      return false;
    } catch (e) {
      return false;
    }
  }

  function getSupportedQualityValues(player) {
    try {
      const supported = player?.getSupportedQualityList?.();
      if (!Array.isArray(supported)) return [];
      const toNum = (item) => Number(item && typeof item === 'object'
        ? (item.quality ?? item.qn ?? item.value) : item);
      const filterNeedLogin = !!options.enableProtocolUnlock || PAGE_RE.bangumi.test(location.href);
      const unlocked = supported
        .filter((item) => {
          if (!item || typeof item !== 'object') return true;
          if (item.need_vip || item.needVip) return false;
          if (filterNeedLogin && (item.need_login || item.needLogin)) return false;
          return true;
        })
        .map(toNum)
        .filter(value => Number.isFinite(value) && value > 0);
      if (unlocked.length) return unlocked;
      return supported.map(toNum).filter(value => Number.isFinite(value) && value > 0);
    } catch (e) { return []; }
  }

  function getCurrentPlayerQuality(player) {
    for (const method of ['getQuality', 'getCurrentQuality']) {
      try {
        const current = player?.[method]?.();
        const value = current && typeof current === 'object'
          ? (current.nowQ ?? current.quality ?? current.qn) : current;
        const quality = Number(value);
        if (Number.isFinite(quality) && quality > 0) return quality;
      } catch (e) {}
    }
    return null;
  }

  function getKnownQualityState(player = unsafeWindow.player) {
    const effectiveTarget = getEffectiveTargetQn(player);
    const current = getCurrentPlayerQuality(player);
    if (current != null) return current >= effectiveTarget ? 'high' : 'low';
    try {
      const label = document.querySelector('.bpx-player-ctrl-quality-result, .bpx-player-ctrl-quality-name')?.textContent?.trim();
      if (!label || /自动/.test(label)) return 'unknown';
      if (/4K|8K|杜比|Dolby|HDR|超高清/i.test(label)) return 'high';
      const height = label.match(/\b(360|480|720|1080|1440|2160|4320)\s*[pP]\b/);
      const qnToHeight = { 16: 360, 32: 480, 64: 720, 80: 1080 };
      const targetHeight = qnToHeight[effectiveTarget] || Number(options.preferQuality);
      if (height) return Number(height[1]) >= targetHeight ? 'high' : 'low';
      return 'unknown';
    } catch (e) {
      return 'unknown';
    }
  }

  function canForceTrialQuality(enabled, qualityState, lastActionAt = 0, now = Date.now()) {
    return Boolean(enabled) && qualityState === 'low' && now - lastActionAt >= 5000;
  }

  function scheduleForceQuality(times = 6, gap = 500) {
    if (_forceQualityTimer) {
      clearTimeout(_forceQualityTimer);
      _forceQualityTimer = null;
    }
    const generation = _videoGeneration;
    let n = 0;
    const tick = () => {
      _forceQualityTimer = null;
      if (generation !== _videoGeneration) return;
      const cur = getCurrentPlayerQuality(unsafeWindow.player);
      if (cur != null && cur >= getEffectiveTargetQn()) return;
      const switched = forcePlayerTargetQuality('retry-' + n);
      if (!switched && cur != null) return;
      n += 1;
      if (n < times) _forceQualityTimer = setTimeout(tick, gap);
    };
    _forceQualityTimer = setTimeout(tick, 120);
  }

  // 兼容普通视频 (json.data) 与番剧/影视 PGC/OGV (json.data.video_info / json.result.video_info / json.result)
  function getPlayurlPayload(json) {
    if (!json || typeof json !== 'object') return null;
    if (json.data?.video_info && typeof json.data.video_info === 'object') return json.data.video_info;
    if (json.data && typeof json.data === 'object') return json.data;
    if (json.result?.video_info && typeof json.result.video_info === 'object') return json.result.video_info;
    if (json.result && typeof json.result === 'object') return json.result;
    return null;
  }

  function maxQnOfPlayurl(json) {
    try {
      const d = getPlayurlPayload(json);
      if (!d) return 0;
      if (d.dash?.video?.length) return Math.max(...d.dash.video.map(v => v.id || 0));
      if (Array.isArray(d.accept_quality) && d.accept_quality.length) return Math.max(...d.accept_quality);
      return d.quality || 0;
    } catch (e) {
      return 0;
    }
  }

  function pickPlayablePlayurl(...candidates) {
    const playable = candidates.filter(hasPlayableMedia);
    if (!playable.length) return null;
    const unrestricted = playable.filter(candidate => {
      const data = getPlayurlPayload(candidate) || {};
      return data.isPreview !== 1 && data.isPreview !== true
        && data.is_preview !== 1 && data.is_preview !== true
        && data.preview !== 1 && data.preview !== true
        && data.need_login !== 1 && data.need_login !== true
        && !isTruncatedPreviewPlayurl(data);
    });
    if (!unrestricted.length) return null;
    return unrestricted.reduce((best, candidate) =>
      maxQnOfPlayurl(candidate) >= maxQnOfPlayurl(best) ? candidate : best
    );
  }

  async function proactiveRefetchPlayurl(reason = 'spa', forcedIds = null, generation = _videoGeneration) {
    if (!options.enableProtocolUnlock || isBilibiliLoggedIn() || PAGE_RE.bangumi.test(location.href)) return false;
    try {
      ensureFakeLoginCookie();
      patchPlayerProfileQuality();

      let aid, cid, bvid;
      if (forcedIds?.cid && (forcedIds.aid || forcedIds.bvid)) {
        ({ aid, cid, bvid } = forcedIds);
      } else {
        // SPA 切片后 state 常滞后，先等到 URL 与 state 对齐
        await waitForVideoStateReady(1200, 80);
        const ready = await resolveCurrentVideoIds();
        aid = ready.aid;
        cid = ready.cid;
        bvid = ready.bvid;
      }
      if (generation !== _videoGeneration) return false;
      if (!cid || (!aid && !bvid)) {
        console.warn('[Bilibili脚本] 主动重签跳过：缺少 aid/cid', reason, { aid, cid, bvid });
        return false;
      }

      const params = {
        fnval: '4048',
        fourk: '1',
        qn: String(getTargetQn()),
        try_look: '1',
        platform: 'pc',
        high_quality: '1',
        is_html5: '1',
        cid: String(cid)
      };
      if (aid) params.avid = String(aid);
      if (bvid) params.bvid = String(bvid);

      const qs = await getWbiQueryString(params);
      const rawUrl = `https://api.bilibili.com/x/player/wbi/playurl?${qs}`;
      const res = await nativePageFetch(rawUrl, { credentials: 'include', method: 'GET' });
      let json = await parseFetchResponseJson(res);
      if (generation !== _videoGeneration) return false;

      if (isTrialOnlyPlayurl(json)) {
        const params2 = { ...params };
        delete params2.try_look;
        const qs2 = await getWbiQueryString(params2);
        const res2 = await nativePageFetch(`https://api.bilibili.com/x/player/wbi/playurl?${qs2}`, {
          credentials: 'include',
          method: 'GET'
        });
        const json2 = await parseFetchResponseJson(res2);
        if (generation !== _videoGeneration) return false;
        json = pickPlayablePlayurl(json, json2);
      }

      if (hasPlayableMedia(json)) {
        json = normalizePlayurlQuality(json);
        const reqKey = `${bvid || aid}_${cid}`;
        if (generation !== _videoGeneration) return false;
        writePlayinfo(json, reqKey, generation, true);
        console.log('[Bilibili脚本] 主动重签 playurl 成功:', reason, reqKey, 'qn=', json?.data?.quality);
        return true;
      }
    } catch (e) {
      console.warn('[Bilibili脚本] 主动重签 playurl 失败:', reason, e);
    }
    return false;
  }

  // 把高清 playinfo 推给已存在的 player 实例（SPA 切片关键）
  function applyHighQualityToPlayer(json, reason = '') {
    try {
      if (!json || json.code !== 0) return;
      const player = unsafeWindow.player;
      if (!player) return;
      const target = getEffectiveTargetQn();
      const curNow = getCurrentPlayerQuality(player);
      if (curNow != null && curNow >= target) return;
      const payload = json.data || json;

      // 常见内部入口：updatePlayurl / setPlayurl / reloadMedia
      const candidates = [
        'updatePlayurl',
        'setPlayurl',
        'setPlayInfo',
        'updateMediaData',
        'reloadMediaData',
        'setMediaData',
        'core_updatePlayurl',
        'core_setPlayurl'
      ];
      for (const name of candidates) {
        if (typeof player[name] === 'function') {
          try {
            Promise.resolve(player[name](payload)).catch(() => {});
            console.log('[Bilibili脚本] 已调用 player.' + name, reason);
            break;
          } catch (e) {}
        }
      }

      // 部分版本把 playurl 挂在 player 内部 store
      try {
        if (player.core && typeof player.core.updatePlayurl === 'function') {
          Promise.resolve(player.core.updatePlayurl(payload)).catch(() => {});
        }
      } catch (e) {}

      forcePlayerTargetQuality('apply-' + reason);

      // 若仍低档，延迟再推一轮（给 SPA 播放器换源时间）
      const generation = _videoGeneration;
      setTimeout(() => {
        try {
          if (generation !== _videoGeneration) return;
          const cur = getCurrentPlayerQuality(player);
          if (cur != null && cur < getEffectiveTargetQn()) {
            forcePlayerTargetQuality('apply-delay-' + reason);
          }
        } catch (e) {}
      }, 600);
    } catch (e) {}
  }

  // 首次进入页面时 __INITIAL_STATE__ 滞后，BVxxx_ -> BVxxx_cid 或路径占位 -> media_cid 属于同视频补齐 cid，不是 SPA 切视频
  function isSameVideoInitialHydration(prevKey, nextKey) {
    if (!prevKey || !nextKey || prevKey === nextKey) return false;
    const prevStr = String(prevKey);
    const nextStr = String(nextKey);
    if (prevStr.startsWith('/') && /^[^/]+_[^_]+$/.test(nextStr)) return true;
    const prevParts = prevStr.split('_');
    const nextParts = nextStr.split('_');
    if (prevParts.length !== 2 || nextParts.length !== 2) return false;
    return !!prevParts[0]
      && prevParts[0].toUpperCase() === nextParts[0].toUpperCase()
      && !prevParts[1]
      && !!nextParts[1];
  }

  let _spaResetToken = 0;
  function resetPlayinfoForNewVideo(reason = 'spa') {
    const token = ++_spaResetToken;
    const generation = ++_videoGeneration;
    if (_forceQualityTimer) {
      clearTimeout(_forceQualityTimer);
      _forceQualityTimer = null;
    }
    _playinfoCache = null;
    _playinfoKey = '';
    resetQualityCapState();
    ensureFakeLoginCookie();
    patchPlayerProfileQuality();
    try {
      Object.defineProperty(unsafeWindow, '__playinfo__', {
        get: () => _playinfoCache,
        set: (v) => { if (_playinfoWriteAllow) _playinfoCache = v; },
        configurable: true
      });
    } catch (e) {}
    try {
      const s = document.createElement('script');
      s.textContent = 'window.playurlSSRData = {}; try { window.__playinfo__ = null; } catch (e) {}';
      document.documentElement.appendChild(s);
      document.documentElement.removeChild(s);
    } catch (e) {
      try { unsafeWindow.__playinfo__ = null; } catch (e2) {}
    }

    // 等待 state 对齐后再重签，避免用旧 aid/cid 抢跑；番剧走自身 PGC/OGV 接口不触发 UGC 重签
    const run = async (tag) => {
      if (token !== _spaResetToken) return;
      const cur = getCurrentPlayerQuality(unsafeWindow.player);
      if (cur != null && cur >= getEffectiveTargetQn() && _actualPlayurlMaxQn >= getEffectiveTargetQn()) return;
      if (!PAGE_RE.bangumi.test(location.href)) {
        await proactiveRefetchPlayurl(tag, null, generation);
      }
      if (token !== _spaResetToken) return;
      scheduleForceQuality(4, 450);
    };

    run(reason);
    setTimeout(() => {
      if (token !== _spaResetToken) return;
      const cur = getCurrentPlayerQuality(unsafeWindow.player);
      if (cur == null || cur < getEffectiveTargetQn()) run(reason + '-delay1');
    }, 1000);
    console.log('[Bilibili脚本] 视频切换，清理 playinfo 并强制目标画质:', reason, getCurrentVideoKey());
  }

  // SPA 切视频：按规范化媒体标识 + aid/cid 判断，忽略末尾斜杠补全与 vd_source 追踪参数写入
  function installSpaPlayinfoReset() {
    let lastVideoKey = getCurrentVideoKey();
    let lastCanonicalUrlKey = getCanonicalPlaybackUrlKey(location.href);
    let pollTimer = null;

    const stopPoll = () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const triggerSwitch = (reason) => {
      if (!isPlaybackPage()) {
        stopPoll();
        return;
      }
      startPoll();
      const key = getCurrentVideoKey();
      const canonicalUrlKey = getCanonicalPlaybackUrlKey(location.href);
      const urlMediaChanged = canonicalUrlKey !== lastCanonicalUrlKey;
      const keyChanged = Boolean(key && lastVideoKey && key !== lastVideoKey);
      if (!urlMediaChanged && !keyChanged) {
        if (key && !lastVideoKey) lastVideoKey = key;
        return;
      }
      if (!urlMediaChanged && isSameVideoInitialHydration(lastVideoKey, key)) {
        lastVideoKey = key;
        return;
      }
      const prevVideoKey = lastVideoKey;
      lastCanonicalUrlKey = canonicalUrlKey;
      if (urlMediaChanged && key && key === prevVideoKey) {
        const prefix = String(key).split('_')[0];
        lastVideoKey = prefix ? `${prefix}_` : '';
      } else if (key) {
        lastVideoKey = key;
      }
      resetPlayinfoForNewVideo(reason);
    };

    const startPoll = () => {
      if (pollTimer || document.hidden || !isPlaybackPage()) return;
      pollTimer = setInterval(() => {
        try {
          if (document.hidden || !isPlaybackPage()) {
            stopPoll();
            return;
          }
          triggerSwitch('poll-watch');
        } catch (e) {}
      }, 400);
    };

    const wrapHistory = (type) => {
      const origin = history[type];
      if (typeof origin !== 'function' || origin.__bfqPatched) return;
      const wrapped = function (...args) {
        const ret = origin.apply(this, args);
        setTimeout(() => {
          try { triggerSwitch(type); } catch (e) {}
        }, 0);
        return ret;
      };
      wrapped.__bfqPatched = true;
      history[type] = wrapped;
    };

    try {
      wrapHistory('pushState');
      wrapHistory('replaceState');
      window.addEventListener('popstate', () => triggerSwitch('popstate'));
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) stopPoll();
        else startPoll();
      });
    } catch (e) {}

    // 规范化媒体标识 / aid / cid 轮询（仅在播放页可见时运行）
    startPoll();
  }

  // 协议级开启时也装：试用按钮点击 + 画质掉落监听 + SPA 切视频检测
  function installAlwaysQualityGuard() {
    if (isBilibiliLoggedIn()) return;
    if (!isPlaybackPage()) return;
    if (!options.enableProtocolUnlock) return;

    let dropStarted = false;
    let lastRefetchAt = 0;
    const startDropWatcher = () => {
      if (dropStarted) return;
      dropStarted = true;
      setInterval(() => {
        try {
          const target = getEffectiveTargetQn();
          const player = unsafeWindow.player;
          const cur = getCurrentPlayerQuality(player);
          const supported = getSupportedQualityValues(player);
          if (cur == null) return;

          // 菜单已有目标档但当前仍是低档：说明流未真正切档
          const stuckLow = cur < target;
          const menuHasTarget = Array.isArray(supported) && supported.includes(target);

          if (!stuckLow) {
            _dropWatchLastCur = cur;
            _dropWatchStuckStreak = 0;
            _dropWatchFirstStuckAt = 0;
            return;
          }

          // 若连续切换且经过足够时间窗后画质仍停留在同一低档（如番剧/低清源无更高可播流），自动封顶至当前最高档并停止重试
          const now = Date.now();
          if (_dropWatchLastCur === cur) {
            _dropWatchStuckStreak += 1;
            if (!_dropWatchFirstStuckAt) _dropWatchFirstStuckAt = now;
          } else {
            _dropWatchLastCur = cur;
            _dropWatchStuckStreak = 1;
            _dropWatchFirstStuckAt = now;
          }
          if (_dropWatchStuckStreak >= 4 && now - _dropWatchFirstStuckAt >= 8000) {
            _dropWatchCapQn = cur;
            return;
          }

          const switched = forcePlayerTargetQuality(menuHasTarget ? 'drop-exact' : 'drop-watch');
          if (!switched) {
            _dropWatchCapQn = cur;
            return;
          }
          // 持续卡低档时主动重签 playurl（番剧不走 UGC playurl，且避免服务端已封顶时无限重签）
          if (!PAGE_RE.bangumi.test(location.href) && _refetchFailStreak < 2 && Date.now() - lastRefetchAt > 5000 && options.enableProtocolUnlock) {
            lastRefetchAt = Date.now();
            proactiveRefetchPlayurl('drop-stuck');
          }
        } catch (e) {}
      }, CONFIG.RE_UNLOCK_INTERVAL);
    };

    const observeTrialButton = () => {
      const checkTrialButton = () => {
        const btn = document.querySelector('.bpx-player-toast-confirm-login');
        if (!btn || btn.dataset.bfqClicked) return;
        btn.dataset.bfqClicked = '1';
        setTimeout(() => {
          if (!btn.isConnected) return;
          try { btn.click(); } catch (e) {}
          scheduleForceQuality(10, 600);
          startDropWatcher();
          setTimeout(() => delete btn.dataset.bfqClicked, 2000);
        }, CONFIG.BUTTON_CLICK_DELAY);
      };
      const observer = new MutationObserver(checkTrialButton);
      const root = document.body || document.documentElement;
      if (root) observer.observe(root, { childList: true, subtree: true });
      checkTrialButton();
      setInterval(checkTrialButton, 1500);
    };

    if (options.enableProtocolUnlock) {
      if (document.body) observeTrialButton();
      else document.addEventListener('DOMContentLoaded', observeTrialButton, { once: true });
    }

    // 播放器就绪后按需拔高 + 掉落监听（已达目标档时不重复触发切档）
    const waitPlayer = setInterval(() => {
      const player = unsafeWindow.player;
      if (player && (player.requestQuality || player.setQuality)) {
        clearInterval(waitPlayer);
        patchPlayerProfileQuality();
        const cur = getCurrentPlayerQuality(player);
        if (cur == null || cur < getEffectiveTargetQn(player)) {
          scheduleForceQuality(4, 500);
        }
        startDropWatcher();
      }
    }, 300);
    setTimeout(() => clearInterval(waitPlayer), 30000);

    // 媒体元数据加载完成后检查画质；同一媒体源去重，且已拿到高画质流时绝不在开播 3~5 秒二次主动重签刷缓冲
    const bindMediaQualityHook = () => {
      try {
        const media = unsafeWindow.player?.mediaElement?.();
        if (!media || media.dataset.bfqQualityHook) return;
        media.dataset.bfqQualityHook = '1';
        let lastCheckedSrc = '';
        const reforce = () => {
          const srcKey = `${_videoGeneration}:${media.currentSrc || media.src || ''}`;
          if (srcKey && srcKey === lastCheckedSrc) return;
          lastCheckedSrc = srcKey;
          const target = getEffectiveTargetQn();
          const cur = getCurrentPlayerQuality(unsafeWindow.player);
          if (cur != null && cur >= target) return;
          scheduleForceQuality(3, 500);
          if (!PAGE_RE.bangumi.test(location.href)
            && options.enableProtocolUnlock
            && _actualPlayurlMaxQn < target
            && _refetchFailStreak < 2) {
            if (cur != null && cur < target && Date.now() - lastRefetchAt > 5000) {
              lastRefetchAt = Date.now();
              proactiveRefetchPlayurl('media-event');
            }
          }
        };
        media.addEventListener('loadeddata', reforce, true);
        media.addEventListener('loadedmetadata', reforce, true);
      } catch (e) {}
    };
    setInterval(bindMediaQualityHook, 1000);
  }

  /* ========== WBI 签名与内置 MD5 ========== */
  let _wbiMixinKey = null;
  let _wbiMixinKeyTs = 0;
  let _wbiMixinKeyPromise = null;
  const WBI_MIXIN_TABLE = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52];
  function computeWbiMixinKeyFromUrls(imgUrl, subUrl) {
    if (!imgUrl || !subUrl) return null;
    const imgKey = imgUrl.slice(imgUrl.lastIndexOf('/') + 1, imgUrl.lastIndexOf('.'));
    const subKey = subUrl.slice(subUrl.lastIndexOf('/') + 1, subUrl.lastIndexOf('.'));
    const originKey = imgKey + subKey;
    if (originKey.length < 64) return null;
    return WBI_MIXIN_TABLE.map(n => originKey[n]).join('').slice(0, 32);
  }
  async function getWbiMixinKey() {
    // 优先读取 B 站页面缓存进 localStorage 的每日 WBI key（同源零延迟）
    try {
      const lsKey = computeWbiMixinKeyFromUrls(localStorage.getItem('wbi_img_url'), localStorage.getItem('wbi_sub_url'));
      if (lsKey) {
        _wbiMixinKey = lsKey;
        _wbiMixinKeyTs = Date.now();
        return lsKey;
      }
    } catch (e) {}
    if (_wbiMixinKey && Date.now() - _wbiMixinKeyTs < 3600e3) return _wbiMixinKey;
    if (_wbiMixinKeyPromise) return _wbiMixinKeyPromise;
    _wbiMixinKeyPromise = (async () => {
      const navJson = await nativePageFetch('https://api.bilibili.com/x/web-interface/nav', { credentials: 'omit' })
        .then(res => res.json())
        .catch(() => null);
      // 未登录时 nav 返回 code=-101，但 data.wbi_img 仍是有效的 WBI 签名材料。
      const wbiImg = navJson?.data?.wbi_img || null;
      const key = computeWbiMixinKeyFromUrls(wbiImg?.img_url, wbiImg?.sub_url);
      if (!key) return null;
      _wbiMixinKey = key;
      _wbiMixinKeyTs = Date.now();
      return _wbiMixinKey;
    })();
    try {
      return await _wbiMixinKeyPromise;
    } finally {
      _wbiMixinKeyPromise = null;
    }
  }

  async function getWbiQueryString(params) {
    const mixinKey = await getWbiMixinKey();
    if (!mixinKey) throw new Error('无法获取 WBI mixin key');
    const p = { ...params };
    delete p.w_rid;
    p.wts = Math.round(Date.now() / 1000);
    const query = Object.keys(p).sort().map(key => {
      const value = p[key].toString().replace(/[!'()*]/g, '');
      return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
    }).join('&');
    const wbiSign = md5(query + mixinKey);
    return query + '&w_rid=' + wbiSign;
  }

  // 内置 MD5，避免依赖外部 @require 在网络受限或被拦截时导致整个脚本不执行。
  function md5(input) {
    const bytes = new TextEncoder().encode(String(input));
    const wordCount = (((bytes.length + 8) >> 6) + 1) * 16;
    const words = new Uint32Array(wordCount);
    for (let i = 0; i < bytes.length; i++) words[i >> 2] |= bytes[i] << ((i & 3) * 8);
    words[bytes.length >> 2] |= 0x80 << ((bytes.length & 3) * 8);
    words[wordCount - 2] = (bytes.length * 8) >>> 0;
    words[wordCount - 1] = Math.floor(bytes.length / 0x20000000) >>> 0;

    let a = 0x67452301; let b = 0xefcdab89; let c = 0x98badcfe; let d = 0x10325476;
    const rol = (x, n) => (x << n) | (x >>> (32 - n));
    const add = (x, y) => (x + y) >>> 0;
    const ff = (x, y, z) => (x & y) | (~x & z);
    const gg = (x, y, z) => (x & z) | (y & ~z);
    const hh = (x, y, z) => x ^ y ^ z;
    const ii = (x, y, z) => y ^ (x | ~z);
    const step = (fn, aa, bb, cc, dd, x, s, t) => add(rol(add(add(aa, fn(bb, cc, dd)), add(x, t)), s), bb);

    for (let offset = 0; offset < wordCount; offset += 16) {
      const oa = a; const ob = b; const oc = c; const od = d;
      a = step(ff, a, b, c, d, words[offset], 7, 0xd76aa478);
      d = step(ff, d, a, b, c, words[offset + 1], 12, 0xe8c7b756);
      c = step(ff, c, d, a, b, words[offset + 2], 17, 0x242070db);
      b = step(ff, b, c, d, a, words[offset + 3], 22, 0xc1bdceee);
      a = step(ff, a, b, c, d, words[offset + 4], 7, 0xf57c0faf);
      d = step(ff, d, a, b, c, words[offset + 5], 12, 0x4787c62a);
      c = step(ff, c, d, a, b, words[offset + 6], 17, 0xa8304613);
      b = step(ff, b, c, d, a, words[offset + 7], 22, 0xfd469501);
      a = step(ff, a, b, c, d, words[offset + 8], 7, 0x698098d8);
      d = step(ff, d, a, b, c, words[offset + 9], 12, 0x8b44f7af);
      c = step(ff, c, d, a, b, words[offset + 10], 17, 0xffff5bb1);
      b = step(ff, b, c, d, a, words[offset + 11], 22, 0x895cd7be);
      a = step(ff, a, b, c, d, words[offset + 12], 7, 0x6b901122);
      d = step(ff, d, a, b, c, words[offset + 13], 12, 0xfd987193);
      c = step(ff, c, d, a, b, words[offset + 14], 17, 0xa679438e);
      b = step(ff, b, c, d, a, words[offset + 15], 22, 0x49b40821);
      a = step(gg, a, b, c, d, words[offset + 1], 5, 0xf61e2562);
      d = step(gg, d, a, b, c, words[offset + 6], 9, 0xc040b340);
      c = step(gg, c, d, a, b, words[offset + 11], 14, 0x265e5a51);
      b = step(gg, b, c, d, a, words[offset], 20, 0xe9b6c7aa);
      a = step(gg, a, b, c, d, words[offset + 5], 5, 0xd62f105d);
      d = step(gg, d, a, b, c, words[offset + 10], 9, 0x02441453);
      c = step(gg, c, d, a, b, words[offset + 15], 14, 0xd8a1e681);
      b = step(gg, b, c, d, a, words[offset + 4], 20, 0xe7d3fbc8);
      a = step(gg, a, b, c, d, words[offset + 9], 5, 0x21e1cde6);
      d = step(gg, d, a, b, c, words[offset + 14], 9, 0xc33707d6);
      c = step(gg, c, d, a, b, words[offset + 3], 14, 0xf4d50d87);
      b = step(gg, b, c, d, a, words[offset + 8], 20, 0x455a14ed);
      a = step(gg, a, b, c, d, words[offset + 13], 5, 0xa9e3e905);
      d = step(gg, d, a, b, c, words[offset + 2], 9, 0xfcefa3f8);
      c = step(gg, c, d, a, b, words[offset + 7], 14, 0x676f02d9);
      b = step(gg, b, c, d, a, words[offset + 12], 20, 0x8d2a4c8a);
      a = step(hh, a, b, c, d, words[offset + 5], 4, 0xfffa3942);
      d = step(hh, d, a, b, c, words[offset + 8], 11, 0x8771f681);
      c = step(hh, c, d, a, b, words[offset + 11], 16, 0x6d9d6122);
      b = step(hh, b, c, d, a, words[offset + 14], 23, 0xfde5380c);
      a = step(hh, a, b, c, d, words[offset + 1], 4, 0xa4beea44);
      d = step(hh, d, a, b, c, words[offset + 4], 11, 0x4bdecfa9);
      c = step(hh, c, d, a, b, words[offset + 7], 16, 0xf6bb4b60);
      b = step(hh, b, c, d, a, words[offset + 10], 23, 0xbebfbc70);
      a = step(hh, a, b, c, d, words[offset + 13], 4, 0x289b7ec6);
      d = step(hh, d, a, b, c, words[offset], 11, 0xeaa127fa);
      c = step(hh, c, d, a, b, words[offset + 3], 16, 0xd4ef3085);
      b = step(hh, b, c, d, a, words[offset + 6], 23, 0x04881d05);
      a = step(hh, a, b, c, d, words[offset + 9], 4, 0xd9d4d039);
      d = step(hh, d, a, b, c, words[offset + 12], 11, 0xe6db99e5);
      c = step(hh, c, d, a, b, words[offset + 15], 16, 0x1fa27cf8);
      b = step(hh, b, c, d, a, words[offset + 2], 23, 0xc4ac5665);
      a = step(ii, a, b, c, d, words[offset], 6, 0xf4292244);
      d = step(ii, d, a, b, c, words[offset + 7], 10, 0x432aff97);
      c = step(ii, c, d, a, b, words[offset + 14], 15, 0xab9423a7);
      b = step(ii, b, c, d, a, words[offset + 5], 21, 0xfc93a039);
      a = step(ii, a, b, c, d, words[offset + 12], 6, 0x655b59c3);
      d = step(ii, d, a, b, c, words[offset + 3], 10, 0x8f0ccc92);
      c = step(ii, c, d, a, b, words[offset + 10], 15, 0xffeff47d);
      b = step(ii, b, c, d, a, words[offset + 1], 21, 0x85845dd1);
      a = step(ii, a, b, c, d, words[offset + 8], 6, 0x6fa87e4f);
      d = step(ii, d, a, b, c, words[offset + 15], 10, 0xfe2ce6e0);
      c = step(ii, c, d, a, b, words[offset + 6], 15, 0xa3014314);
      b = step(ii, b, c, d, a, words[offset + 13], 21, 0x4e0811a1);
      a = step(ii, a, b, c, d, words[offset + 4], 6, 0xf7537e82);
      d = step(ii, d, a, b, c, words[offset + 11], 10, 0xbd3af235);
      c = step(ii, c, d, a, b, words[offset + 2], 15, 0x2ad7d2bb);
      b = step(ii, b, c, d, a, words[offset + 9], 21, 0xeb86d391);
      a = add(a, oa); b = add(b, ob); c = add(c, oc); d = add(d, od);
    }
    return [a, b, c, d].map(value => Array.from({ length: 4 }, (_, i) => ((value >>> (i * 8)) & 255).toString(16).padStart(2, '0')).join('')).join('');
  }

  function isCommentDetailPage() {
    return isPlaybackPage() || PAGE_RE.dynamic.test(location.href) || PAGE_RE.opus.test(location.href) || PAGE_RE.article.test(location.href);
  }

  function setupDynamicCommentBtnModifier() {
    if (!PAGE_RE.live.test(location.href) && !PAGE_RE.space.test(location.href)) return;

    const getDynamicLink = (node) => {
      const root = node.closest?.('[data-did], [data-dynamic-id], .opus-card, .bili-dyn-item, .dynamic-card, .card');
      const linkEl = root?.querySelector?.('a[href*="/opus/"], a[href*="t.bilibili.com/"]') ||
        node.closest?.('a[href*="/opus/"], a[href*="t.bilibili.com/"]');
      if (linkEl?.href) return linkEl.href;
      const did = root?.dataset?.did || root?.dataset?.dynamicId;
      return did ? `https://www.bilibili.com/zh-Hans/opus/${did}` : '';
    };

    const bind = () => {
      document.querySelectorAll('[class*="comment"], [aria-label*="评论"], [title*="评论"]').forEach((btn) => {
        if (btn.dataset.bfqCommentBound) return;
        const text = (btn.textContent || btn.getAttribute('aria-label') || btn.getAttribute('title') || '').trim();
        if (!/评论/.test(text)) return;
        const href = getDynamicLink(btn);
        if (!href) return;
        btn.dataset.bfqCommentBound = '1';
        btn.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          location.href = href;
        }, true);
      });
    };

    const start = () => {
      bind();
      new MutationObserver(bind).observe(document.body, { childList: true, subtree: true });
    };

    if (document.body) start();
    else document.addEventListener('DOMContentLoaded', start, { once: true });
  }

  function getLiveAreaFallbackUrl(rawUrl) {
    try {
      const url = new URL(rawUrl, location.href);
      if (url.hostname !== 'api.live.bilibili.com') return null;
      if (url.pathname !== '/xlive/web-interface/v1/second/getList') return null;

      const params = url.searchParams;
      const fallback = new URL('https://api.live.bilibili.com/room/v3/area/getRoomList');
      fallback.searchParams.set('platform', 'web');
      fallback.searchParams.set('parent_area_id', params.get('parent_area_id') || '0');
      fallback.searchParams.set('area_id', params.get('area_id') || '0');
      fallback.searchParams.set('page', params.get('page') || '1');
      fallback.searchParams.set('page_size', params.get('page_size') || '30');
      fallback.searchParams.set('sort_type', params.get('sort_type') || '');
      return {
        url: fallback.toString(),
        page: Number(params.get('page') || '1'),
        pageSize: Number(params.get('page_size') || '30'),
        parentAreaId: Number(params.get('parent_area_id') || '0'),
        areaId: Number(params.get('area_id') || '0')
      };
    } catch(e) {
      return null;
    }
  }

  function isUsableLiveAreaResponse(json, requestInfo) {
    if (!json || json.code !== 0) return false;
    const data = json.data || {};
    if (!Array.isArray(data.list)) return false;

    // case 1：空列表，仅在合理终态时视为可用
    if (data.list.length === 0) {
      return requestInfo.page > 1 || ('has_more' in data && Number(data.has_more) === 0);
    }

    // case 2：列表非空但明显被登录态裁剪——count 与 list 长度严重不匹配
    const count = Number(data.count || 0);
    const pageSize = requestInfo.pageSize || 30;
    const listLen = data.list.length;

    if (count > 0 && listLen < pageSize) {
      const expectedEndPage = Math.ceil(count / pageSize);
      const isLastPage = requestInfo.page >= expectedEndPage;
      if (!isLastPage) {
        console.warn('[直播分区] 列表疑似被登录态裁剪，走兜底:', {
          areaId: requestInfo.areaId, page: requestInfo.page, listLen, pageSize, count
        });
        return false;
      }
    }

    // case 3：has_more 标记与 list 长度矛盾（has_more=0 但 list 满，或反过来）→ 可能裁剪
    if ('has_more' in data) {
      const hasMore = Number(data.has_more);
      if (hasMore === 0 && listLen >= pageSize && count > requestInfo.page * pageSize) {
        console.warn('[直播分区] has_more 标记与列表长度矛盾，走兜底:', {
          areaId: requestInfo.areaId, page: requestInfo.page, listLen, pageSize, count, hasMore
        });
        return false;
      }
    }

    return true;
  }

  function createLiveAreaJsonResponse(json, NativeResponse) {
    return new NativeResponse(JSON.stringify(json), {
      status: 200,
      statusText: 'OK',
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }

  async function fetchLiveAreaFallbackJson(originFetch, requestInfo, init) {
    const fallbackInit = {
      ...init,
      method: 'GET',
      body: undefined,
      credentials: 'omit'
    };
    const res = await originFetch(requestInfo.url, fallbackInit);
    return mapLiveAreaRoomList(await res.json(), requestInfo);
  }

  async function resolveLiveAreaJson(originFetch, requestInfo, originRequest, originInit) {
    let originJson = null;
    try {
      const originRes = await originFetch(originRequest, originInit);
      originJson = await originRes.clone().json();
      if (isUsableLiveAreaResponse(originJson, requestInfo)) {
        return { json: originJson, response: originRes };
      }
    } catch (e) {
      console.warn('[直播分区] 原接口请求失败，尝试旧接口兜底:', e);
    }

    try {
      return {
        json: await fetchLiveAreaFallbackJson(originFetch, requestInfo, originInit),
        response: null
      };
    } catch (e) {
      console.warn('[直播分区] 旧接口兜底失败:', e);
      if (originJson) return { json: originJson, response: null };
      throw e;
    }
  }

  function mapLiveAreaRoomList(json, requestInfo) {
    if (!json || json.code !== 0) return json;
    const oldData = json.data || {};
    const list = (oldData.list || []).map((item) => {
      const roomid = item.roomid || item.room_id;
      return {
        ...item,
        roomid,
        uid: item.uid || item.anchor_id || 0,
        title: item.title || '',
        uname: item.uname || item.user_name || '',
        cover: item.cover || item.user_cover || item.system_cover || '',
        user_cover: item.user_cover || item.cover || item.system_cover || '',
        system_cover: item.system_cover || item.keyframe || item.cover || '',
        face: item.face || item.avatar || '',
        link: item.link || `/${roomid}`,
        parent_id: item.parent_id || requestInfo.parentAreaId,
        area_id: item.area_id || requestInfo.areaId,
        area_v2_id: item.area_v2_id || item.area_id || requestInfo.areaId,
        area_v2_parent_id: item.area_v2_parent_id || item.parent_id || requestInfo.parentAreaId,
        area_v2_name: item.area_v2_name || item.area_name || '',
        area_v2_parent_name: item.area_v2_parent_name || item.parent_area_name || '',
        show_cover: item.show_cover || 'roomCover',
        is_auto_play: item.is_auto_play || 0,
        pendant_info: item.pendant_info || {},
        watched_show: item.watched_show || {}
      };
    });
    const count = Number(oldData.count || 0);
    const pageSize = Math.max(requestInfo.pageSize || 30, list.length || 0, 1);
    // 宁可多翻一页空也不提前停：count 已知时严格按 count 判；count 缺失时倾向 has_more=1，
    // 让前端多翻一页验证，避免旧接口真实数据被误判为末页导致「显示不全」
    let hasMore;
    if (count > 0) {
      hasMore = requestInfo.page * pageSize < count ? 1 : 0;
    } else {
      hasMore = list.length >= pageSize ? 1 : 0;
      if (list.length > 0 && list.length < pageSize) {
        console.warn('[直播分区] 旧接口返回不完整但 count 缺失，保守置 has_more=1:', {
          areaId: requestInfo.areaId, page: requestInfo.page, listLen: list.length, pageSize
        });
        hasMore = 1;
      }
    }
    return {
      code: 0,
      msg: json.msg || 'success',
      message: json.message || json.msg || 'success',
      ttl: json.ttl ?? 1,
      data: {
        list,
        count,
        total: count,
        total_count: count,
        page: requestInfo.page,
        page_size: requestInfo.pageSize,
        banner: oldData.banner || [],
        tags: oldData.tags || [],
        new_tags: oldData.new_tags || [],
        has_more: hasMore,
        vajra: oldData.vajra || [],
        cover_source: oldData.cover_source || 0
      }
    };
  }

  /* ========== 协议级画质解锁（拦截 playurl，服务端直接出 1080P）========== */
  const PROTOCOL_UNLOCK_TARGET_QN = 80;
  let playurlUnlockInstalled = false;

  function isPgcPlayurlUrl(rawUrl) {
    if (!rawUrl) return false;
    return rawUrl.includes('/pgc/player/web/playurl')
      || rawUrl.includes('/pgc/player/web/v2/playurl')
      || rawUrl.includes('/ogv/player/playview');
  }

  const _bangumiArcCache = new Map();
  function cacheBangumiArc(key, arc) {
    if (!arc || typeof arc !== 'object') return;
    const aid = String(arc.aid || arc.avid || '');
    const cid = String(arc.cid || '');
    const bvid = String(arc.bvid || '');
    if (!aid || !cid) return;
    const entry = { aid, cid, bvid };
    if (key) _bangumiArcCache.set(String(key).toLowerCase(), entry);
    _bangumiArcCache.set('last', entry);
  }

  function extractRequestedQn(rawUrl) {
    try {
      const qn = Number(new URL(rawUrl, location.href).searchParams.get('qn') || 0);
      return Number.isFinite(qn) && qn > 0 ? qn : 0;
    } catch (e) {
      return 0;
    }
  }

  function patchBangumiUserStatus(payload) {
    try {
      const status = payload?.result?.user_status || payload?.data?.user_status;
      if (!status || typeof status !== 'object') return;
      const { dueMs } = buildGuestVipData();
      status.is_login = typeof status.is_login === 'boolean' ? true : 1;
      status.vip_info = Object.assign({}, status.vip_info, {
        status: 1,
        type: 2,
        due_date: dueMs
      });
    } catch (e) {}
  }

  function shouldUpgradePgcPayload(json, rawUrl = '') {
    if (!json || json.code !== 0) return false;
    const data = getPlayurlPayload(json);
    if (!data) return false;
    if (data.is_preview === 1 || data.is_preview === true || data.isPreview === 1 || data.isPreview === true || data.preview === 1 || data.preview === true) {
      return false;
    }
    const declared = declaredMaxQn(json);
    const actual = maxQnOfPlayurl(json);
    if (declared <= 0) return false;
    const desired = Math.min(Math.max(getTargetQn(), extractRequestedQn(rawUrl)), declared);
    return desired > actual;
  }

  async function resolveBangumiArcIds(json, rawUrl = '', hint = null) {
    const directArc = hint?.arc || json?.result?.arc || json?.data?.arc;
    if (directArc?.aid && directArc?.cid) {
      cacheBangumiArc(hint?.epId ? `ep${hint.epId}` : getUrlBangumiId(), directArc);
      return { aid: String(directArc.aid), cid: String(directArc.cid), bvid: String(directArc.bvid || '') };
    }
    let epId = String(hint?.epId || '').replace(/^ep/i, '');
    try {
      const u = new URL(rawUrl || location.href, location.href);
      const urlAid = u.searchParams.get('avid') || u.searchParams.get('aid') || '';
      const urlCid = u.searchParams.get('cid') || '';
      if (!epId) epId = String(u.searchParams.get('ep_id') || '').replace(/^ep/i, '');
      if (urlAid && urlCid) {
        const entry = { aid: urlAid, cid: urlCid, bvid: u.searchParams.get('bvid') || '' };
        cacheBangumiArc(epId ? `ep${epId}` : getUrlBangumiId(), entry);
        return entry;
      }
    } catch (e) {}

    if (!epId) {
      const m = getUrlBangumiId().match(/^ep(\d+)$/i);
      if (m) epId = m[1];
    }
    if (epId) {
      const cached = _bangumiArcCache.get(`ep${epId}`);
      if (cached?.aid && cached?.cid) return cached;
    }

    const stateIds = getVideoIdsFromState();
    if (stateIds.aid && stateIds.cid) return stateIds;

    if (epId) {
      try {
        const res = await nativePageFetch(`https://api.bilibili.com/pgc/view/web/season?ep_id=${encodeURIComponent(epId)}`, {
          credentials: 'include',
          method: 'GET'
        });
        const seasonJson = await parseFetchResponseJson(res);
        const episodes = seasonJson?.result?.episodes;
        if (Array.isArray(episodes)) {
          for (const ep of episodes) {
            if (ep?.id && ep?.aid && ep?.cid) {
              cacheBangumiArc(`ep${ep.id}`, { aid: ep.aid, cid: ep.cid, bvid: ep.bvid || '' });
            }
          }
          const found = _bangumiArcCache.get(`ep${epId}`);
          if (found?.aid && found?.cid) return found;
        }
      } catch (e) {}
    }

    return _bangumiArcCache.get('last') || { aid: '', cid: '', bvid: '' };
  }

  function graftUgcDashIntoPgc(pgcJson, ugcJson, desiredQn) {
    const pgcData = getPlayurlPayload(pgcJson);
    const ugcData = getPlayurlPayload(ugcJson);
    if (!pgcData || !ugcData || ugcJson?.code !== 0) return false;
    if (!Array.isArray(ugcData.dash?.video) || !ugcData.dash.video.length) return false;

    const pgcActual = maxQnOfPlayurl(pgcJson);
    const ugcActual = maxQnOfPlayurl(ugcJson);
    if (ugcActual <= pgcActual) return false;

    const pgcLen = Number(pgcData.timelength || (pgcData.dash?.duration ? pgcData.dash.duration * 1000 : 0) || 0);
    const ugcLen = Number(ugcData.timelength || (ugcData.dash?.duration ? ugcData.dash.duration * 1000 : 0) || 0);
    if (pgcLen > 0 && (ugcLen === 0 || ugcLen < pgcLen * 0.85)) {
      console.warn('[Bilibili脚本] 番剧 UGC 流时长不匹配或缺失，放弃嫁接:', { pgcLen, ugcLen });
      return false;
    }

    const normalizeTrack = (t) => {
      if (!t || typeof t !== 'object') return t;
      const sap = t.startWithSAP ?? t.startWithSap ?? t.start_with_sap;
      return sap != null ? { ...t, startWithSAP: sap, start_with_sap: sap } : { ...t };
    };
    const graftedDash = {
      ...ugcData.dash,
      video: ugcData.dash.video.map(normalizeTrack),
      audio: Array.isArray(ugcData.dash.audio) ? ugcData.dash.audio.map(normalizeTrack) : (pgcData.dash?.audio || [])
    };

    pgcData.dash = graftedDash;
    pgcData.need_login = 0;
    pgcData.need_vip = 0;
    pgcData.is_preview = 0;
    pgcData.isPreview = 0;
    const target = Math.min(desiredQn || getTargetQn(), ugcActual);
    pgcData.quality = ugcActual >= target ? target : ugcActual;
    if (Array.isArray(pgcData.accept_quality)) {
      const merged = new Set([...pgcData.accept_quality, ...(ugcData.accept_quality || []), ugcActual]);
      pgcData.accept_quality = [...merged].sort((a, b) => b - a);
    } else if (Array.isArray(ugcData.accept_quality)) {
      pgcData.accept_quality = [...ugcData.accept_quality];
    }
    if (Array.isArray(pgcData.support_formats)) {
      pgcData.support_formats = pgcData.support_formats.map((fmt) => {
        if (!fmt || typeof fmt !== 'object') return fmt;
        const next = { ...fmt };
        if (next.quality != null && next.quality <= ugcActual) {
          next.need_login = false;
          next.need_vip = false;
          delete next.attribute;
        }
        return next;
      });
    }
    return true;
  }

  // 免费番剧（非大会员专享集）在 PGC 未登录接口会被服务端硬锁 480P，改用同集 aid/cid 走 /x/player/playurl 获取真 1080P DASH 流嫁接回 PGC 结构
  async function upgradePgcPlayurlWithUgc(json, rawUrl = '', hint = null) {
    try {
      if (!options.enableProtocolUnlock || isBilibiliLoggedIn()) return false;
      if (!shouldUpgradePgcPayload(json, rawUrl)) return false;

      const declared = declaredMaxQn(json);
      const desired = Math.min(Math.max(getTargetQn(), extractRequestedQn(rawUrl)), declared);
      const { aid, cid } = await resolveBangumiArcIds(json, rawUrl, hint);
      if (!aid || !cid) return false;

      ensureFakeLoginCookie();
      const ugcUrl = `https://api.bilibili.com/x/player/playurl?avid=${encodeURIComponent(aid)}&cid=${encodeURIComponent(cid)}&qn=${encodeURIComponent(String(desired))}&fnval=4048&fourk=1&try_look=1`;
      const res = await nativePageFetch(ugcUrl, { credentials: 'include', method: 'GET' });
      const ugcJson = await parseFetchResponseJson(res);
      return graftUgcDashIntoPgc(json, ugcJson, desired);
    } catch (e) {
      return false;
    }
  }

  function patchBangumiNanoConfig(config) {
    if (!config || typeof config !== 'object') return false;
    const ssrData = config.prefetch?.playUrl;
    const epId = config.episodeId || '';
    const arc = ssrData?.result?.arc || ssrData?.data?.arc;
    if (arc) cacheBangumiArc(epId ? `ep${epId}` : getUrlBangumiId(), arc);

    if (ssrData?.code === 0) {
      patchBangumiUserStatus(ssrData);
    }

    const canWrapReq = typeof config.requestConfig?.reqHttpPlayUrlInfo === 'function';
    if (ssrData && shouldUpgradePgcPayload(ssrData, location.href) && canWrapReq) {
      // 移除低清 480P 同步预取，让 nanoPlayer 走异步 reqHttpPlayUrlInfo 获取 1080P 嫁接流
      delete config.prefetch.playUrl;
      const origReq = config.requestConfig.reqHttpPlayUrlInfo;
      config.requestConfig.reqHttpPlayUrlInfo = async function (...args) {
        const res = await origReq.apply(this, args);
        try {
          const payload = res?.data && typeof res.data === 'object' ? res.data : res;
          if (payload?.code === 0) {
            patchBangumiUserStatus(payload);
            const upgraded = await upgradePgcPlayurlWithUgc(payload, location.href, {
              epId,
              arc: payload?.result?.arc || payload?.data?.arc || arc
            });
            if (upgraded) normalizePlayurlQuality(payload);
            if (config.prefetch && typeof config.prefetch === 'object') {
              config.prefetch.playUrl = payload;
            }
            const reqKey = `${getUrlBangumiId() || (epId ? `ep${epId}` : '')}_${(payload?.result?.arc || arc)?.cid || ''}`;
            recordPlayurlQualityCaps(payload, true, true);
            if (reqKey && reqKey !== '_') _playinfoKey = reqKey;
          }
        } catch (e) {}
        return res;
      };
      return true;
    }

    if (ssrData?.code === 0) {
      recordPlayurlQualityCaps(ssrData, true, true);
    }
    return false;
  }

  let bangumiSsrUnlockInstalled = false;
  function installBangumiSsrUnlock() {
    if (bangumiSsrUnlockInstalled || !PAGE_RE.bangumi.test(location.href) || !options.enableProtocolUnlock || isBilibiliLoggedIn()) return;
    bangumiSsrUnlockInstalled = true;

    // 捕获 SSR 写入的 __PLAYURL_HYDRATE_DATA__ 以提前缓存 aid/cid，并同步 user_status
    try {
      let hydrateVal = unsafeWindow.__PLAYURL_HYDRATE_DATA__;
      if (hydrateVal?.result?.arc) cacheBangumiArc(getUrlBangumiId(), hydrateVal.result.arc);
      Object.defineProperty(unsafeWindow, '__PLAYURL_HYDRATE_DATA__', {
        configurable: true,
        enumerable: true,
        get() { return hydrateVal; },
        set(v) {
          hydrateVal = v;
          try {
            if (v?.result?.arc) cacheBangumiArc(getUrlBangumiId(), v.result.arc);
            if (v?.code === 0) patchBangumiUserStatus(v);
          } catch (e) {}
        }
      });
    } catch (e) {}

    // 劫持 window.nano.createPlayer，在番剧播放器首屏启动前完成免费 1080P 嫁接
    const wrapNano = (nanoObj) => {
      if (!nanoObj || typeof nanoObj !== 'object' || nanoObj.__bfqNanoWrapped) return;
      nanoObj.__bfqNanoWrapped = true;
      let origCreate = typeof nanoObj.createPlayer === 'function' ? nanoObj.createPlayer : null;
      const wrappedCreate = function (config, ...rest) {
        try { patchBangumiNanoConfig(config); } catch (e) {}
        return origCreate.apply(this, [config, ...rest]);
      };
      try {
        Object.defineProperty(nanoObj, 'createPlayer', {
          configurable: true,
          enumerable: true,
          get() { return origCreate ? wrappedCreate : undefined; },
          set(fn) { origCreate = typeof fn === 'function' ? fn : null; }
        });
      } catch (e) {
        if (origCreate) nanoObj.createPlayer = wrappedCreate;
      }
    };

    try {
      let nanoVal = unsafeWindow.nano;
      if (nanoVal) wrapNano(nanoVal);
      Object.defineProperty(unsafeWindow, 'nano', {
        configurable: true,
        enumerable: true,
        get() { return nanoVal; },
        set(v) {
          nanoVal = v;
          if (v) wrapNano(v);
        }
      });
    } catch (e) {}
  }

  function recordPlayurlQualityCaps(json, isNewKey = false, strictActual = false) {
    const declared = declaredMaxQn(json);
    const actual = maxQnOfPlayurl(json);
    const effectiveDeclared = (strictActual || PAGE_RE.bangumi.test(location.href)) && actual > 0
      ? (declared > 0 ? Math.min(declared, actual) : actual)
      : declared;
    if (isNewKey) {
      _dropWatchCapQn = 0;
      _dropWatchLastCur = 0;
      _dropWatchStuckStreak = 0;
      _dropWatchFirstStuckAt = 0;
    }
    if (effectiveDeclared > 0) {
      _videoMaxQn = isNewKey ? effectiveDeclared : Math.max(_videoMaxQn, effectiveDeclared);
    } else if (isNewKey) {
      _videoMaxQn = 0;
    }
    if (actual > 0) {
      _actualPlayurlMaxQn = isNewKey ? actual : Math.max(_actualPlayurlMaxQn, actual);
    } else if (isNewKey) {
      _actualPlayurlMaxQn = 0;
    }
    return { declared: effectiveDeclared, actual };
  }

  function writePlayinfo(json, requestKey = '', generation = _videoGeneration, pushToPlayer = false) {
    try {
      if (!json || json.code !== 0 || generation !== _videoGeneration) return false;
      const isNewKey = !!(requestKey && requestKey !== _playinfoKey);
      const { actual } = recordPlayurlQualityCaps(json, isNewKey, PAGE_RE.bangumi.test(location.href));
      const desired = _videoMaxQn > 0 ? Math.min(getTargetQn(), _videoMaxQn) : getTargetQn();
      if (actual > 0 && actual < desired) {
        _refetchFailStreak += 1;
      } else if (actual >= desired) {
        _refetchFailStreak = 0;
      }
      if (requestKey) _playinfoKey = requestKey;
      _playinfoWriteAllow = true;
      _playinfoCache = json;
      try { unsafeWindow.__playinfo__ = json; } catch (e) {}
      _playinfoWriteAllow = false;
      // 仅在主动重签（非拦截播放器自身请求）且当前画质未达标时，才向已存在的 player 推送高清流
      const cur = getCurrentPlayerQuality(unsafeWindow.player);
      const effectiveTarget = getEffectiveTargetQn();
      if (pushToPlayer && (cur == null || cur < effectiveTarget)) {
        applyHighQualityToPlayer(json, 'write-playinfo');
      }
      if (cur == null || cur < effectiveTarget) {
        scheduleForceQuality(4, 450);
      }
      return true;
    } catch (e) {
      _playinfoWriteAllow = false;
      return false;
    }
  }

  function emitXhrFakeResponse(xhr, json) {
    const text = JSON.stringify(json);
    const responseType = xhr.responseType || '';
    Object.defineProperties(xhr, {
      readyState: { value: 4, configurable: true },
      status: { value: 200, configurable: true },
      statusText: { value: 'OK', configurable: true },
      responseText: { value: text, configurable: true },
      response: { value: responseType === 'json' ? json : text, configurable: true },
      responseURL: { value: xhr.__bfqPlayurlUrl || '', configurable: true },
    });
    try { xhr.dispatchEvent(new Event('readystatechange')); } catch (e) {}
    try { xhr.dispatchEvent(new Event('load')); } catch (e) {}
    try { xhr.dispatchEvent(new Event('loadend')); } catch (e) {}
  }

  function hasPlayableMedia(json) {
    const data = getPlayurlPayload(json);
    return json?.code === 0 && !!data && (
      (Array.isArray(data.dash?.video) && data.dash.video.length > 0)
      || (Array.isArray(data.durl) && data.durl.length > 0)
    );
  }

  function getTargetQn() {
    const map = { 1080: 80, 720: 64, 480: 32, 360: 16 };
    return map[options.preferQuality] || PROTOCOL_UNLOCK_TARGET_QN;
  }

  // 服务端声明的该视频最高可用画质（优先排除未登录不可播的 need_vip 档，避免无 1080P/会员档反复重试）
  function declaredMaxQn(json) {
    try {
      const d = getPlayurlPayload(json);
      if (!d) return 0;
      const list = [];
      if (Array.isArray(d.support_formats) && d.support_formats.length) {
        const nonVip = d.support_formats.filter(f => f && f.quality && !f.need_vip);
        const source = nonVip.length ? nonVip : d.support_formats;
        source.forEach(f => f && f.quality && list.push(f.quality));
      } else if (Array.isArray(d.accept_quality)) {
        list.push(...d.accept_quality);
      }
      if (!list.length && d.quality) list.push(d.quality);
      return list.length ? Math.max(...list) : 0;
    } catch (e) {
      return 0;
    }
  }

  // 视频本身没有目标画质（如最高仅 720P/480P/360P）、用户当前视频手动切低画质或多次重签/切换仍达不到更高档时，不再反复尝试切换/重试
  function getEffectiveTargetQn(player = unsafeWindow.player) {
    let target = _manualQualityChoice > 0 ? _manualQualityChoice : getTargetQn();
    if (_videoMaxQn > 0) {
      target = Math.min(target, _videoMaxQn);
    } else if (player) {
      const supported = getSupportedQualityValues(player);
      if (supported.length) target = Math.min(target, Math.max(...supported));
    }
    if (_refetchFailStreak >= 2 && _actualPlayurlMaxQn > 0) {
      target = Math.min(target, _actualPlayurlMaxQn);
    }
    if (_dropWatchCapQn > 0) {
      target = Math.min(target, _dropWatchCapQn);
    }
    return target;
  }

  async function buildPlayurlUrl(rawUrl, useTryLook = true) {
    const url = new URL(rawUrl, location.href);
    const params = {};
    for (const [k, v] of url.searchParams.entries()) {
      if (k === 'w_rid' || k === 'wts') continue;
      params[k] = v;
    }
    const baseQn = Math.max(getTargetQn(), extractRequestedQn(rawUrl));
    const reqQn = _videoMaxQn > 0 ? Math.min(baseQn, _videoMaxQn) : baseQn;
    params.qn = String(reqQn);
    params.platform = 'pc';
    params.fnval = '4048';
    params.fourk = '1';
    if (useTryLook) params.try_look = '1';
    else delete params.try_look;
    const signedQuery = await getWbiQueryString(params);
    return `${url.origin}${url.pathname}?${signedQuery}`;
  }

  function getExpectedVideoDurationSeconds() {
    try {
      const state = unsafeWindow.__INITIAL_STATE__ || {};
      const pageNum = Math.max(1, Number(new URL(location.href).searchParams.get('p') || 1));
      const pageDuration = Number(state.videoData?.pages?.[pageNum - 1]?.duration || 0);
      const rawEpDuration = Number(state.epInfo?.duration || 0);
      const epDuration = rawEpDuration > 36000 ? Math.round(rawEpDuration / 1000) : rawEpDuration;
      const videoDuration = Number(state.videoData?.duration || epDuration || 0);
      return pageDuration || videoDuration || 0;
    } catch (e) {
      return 0;
    }
  }

  function isTruncatedPreviewPlayurl(data) {
    const expected = getExpectedVideoDurationSeconds();
    if (expected < 90) return false;
    const streamDuration = Number(data?.dash?.duration || (data?.timelength ? data.timelength / 1000 : 0) || 0);
    return streamDuration > 0 && streamDuration <= 65;
  }

  function isTrialOnlyPlayurl(json) {
    try {
      if (!json || json.code !== 0) return true;
      const data = getPlayurlPayload(json) || {};
      if (data.isPreview === 1 || data.isPreview === true || data.is_preview === 1 || data.is_preview === true || data.preview === 1 || data.preview === true) return true;
      if (data.need_login === 1 || data.need_login === true) return true;
      if (isTruncatedPreviewPlayurl(data)) return true;
      // 以服务端声明的该视频最高画质为上限，避免无 1080P 的视频反复重试
      const declared = declaredMaxQn(json);
      const target = declared > 0 ? Math.min(getTargetQn(), declared) : getTargetQn();
      if (data.dash && Array.isArray(data.dash.video) && data.dash.video.length > 0) {
        return Math.max(...data.dash.video.map(v => v.id || 0)) < target;
      }
      if (Array.isArray(data.durl) && data.durl.length > 0) {
        return (data.quality || 0) < target;
      }
      if (Array.isArray(data.accept_quality) && data.accept_quality.length > 0) {
        return Math.max(...data.accept_quality) < target;
      }
      return true;
    } catch (e) { return true; }
  }

  // 把响应里的 quality / accept 对齐到 dash 实际最高档，并清掉登录/会员锁，方便 SPA 后切 1080
  function normalizePlayurlQuality(json) {
    try {
      const data = getPlayurlPayload(json);
      if (!json || json.code !== 0 || !data) return json;
      const target = _manualQualityChoice > 0 ? _manualQualityChoice : getTargetQn();

      // 清除前端锁档标记（菜单里显示「需登录」的根源）
      data.need_login = 0;
      data.need_vip = 0;
      data.isPreview = 0;
      data.is_preview = 0;
      data.preview = 0;
      if (data.vip_status != null) data.vip_status = 1;
      if (data.vip_type != null && data.vip_type === 0) data.vip_type = 1;

      let maxQn = 0;
      if (data.dash?.video?.length) {
        maxQn = Math.max(...data.dash.video.map(v => v.id || 0));
      } else if (Array.isArray(data.durl) && data.quality) {
        maxQn = data.quality;
      } else if (Array.isArray(data.accept_quality) && data.accept_quality.length) {
        maxQn = Math.max(...data.accept_quality);
      }

      if (maxQn > 0) {
        // 优先展示用户目标档（若流里已有）
        data.quality = maxQn >= target ? target : maxQn;
        if (Array.isArray(data.accept_quality)) {
          const set = new Set(data.accept_quality);
          set.add(maxQn);
          if (maxQn >= target) set.add(target);
          data.accept_quality = [...set].sort((a, b) => b - a);
        } else {
          data.accept_quality = [maxQn, 64, 32, 16].filter((v, i, a) => a.indexOf(v) === i);
        }
      }

      // support_formats：去掉 need_login / need_vip，让清晰度菜单可点 1080
      if (Array.isArray(data.support_formats)) {
        data.support_formats = data.support_formats.map((fmt) => {
          if (!fmt || typeof fmt !== 'object') return fmt;
          const next = { ...fmt };
          if (next.quality != null && next.quality <= maxQn) {
            next.need_login = false;
            next.need_vip = false;
            delete next.attribute;
          }
          return next;
        });
      }

      return json;
    } catch (e) {
      return json;
    }
  }

  // 安全改写 player/wbi/v2：只改 JSON 文本
  function patchPlayerV2JsonText(text) {
    try {
      const json = JSON.parse(text);
      if (!json?.data) return text;
      const data = json.data;
      if (!data.login_mid) data.login_mid = Math.floor(Math.random() * 1e8) + 1;
      if (data.need_login_subtitle != null) data.need_login_subtitle = false;
      if (!data.level_info) data.level_info = {};
      if (!data.level_info.current_level || data.level_info.current_level < 1) {
        data.level_info.current_level = 6;
      }
      // 播放器 widget 可能读这些字段决定画质/试看 UI
      if (data.is_owner != null) data.is_owner = 0;
      if ('answer_status' in data && data.answer_status === 0) data.answer_status = 1;
      return JSON.stringify(json);
    } catch (e) {
      return text;
    }
  }

  function isPlayerV2Url(rawUrl) {
    return !!(rawUrl && rawUrl.includes('/x/player/wbi/v2'));
  }

  // 可多次 json()/text()/arrayBuffer()/clone() 的 Response，避免顶栏二次读 body 失败
  function createReusableJsonResponse(bodyText, baseRes) {
    const text = typeof bodyText === 'string' ? bodyText : JSON.stringify(bodyText || {});
    const status = baseRes?.status || 200;
    const statusText = baseRes?.statusText || 'OK';
    const headers = new Headers(baseRes?.headers || { 'content-type': 'application/json; charset=utf-8' });
    headers.delete('content-length');
    headers.delete('content-encoding');
    if (!headers.has('content-type')) headers.set('content-type', 'application/json; charset=utf-8');

    const makeBodyStream = () => new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      }
    });

    const res = new Response(makeBodyStream(), { status, statusText, headers });
    // 覆盖一次性消费方法与 bodyUsed，始终可重复读
    try {
      Object.defineProperty(res, 'bodyUsed', { get: () => false, configurable: true });
    } catch (e) {}
    res.text = async () => text;
    res.json = async () => JSON.parse(text);
    res.arrayBuffer = async () => {
      const enc = new TextEncoder().encode(text);
      return enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength);
    };
    res.blob = async () => new Blob([text], { type: headers.get('content-type') || 'application/json' });
    res.clone = () => createReusableJsonResponse(text, { status, statusText, headers });
    return res;
  }

  async function parseFetchResponseJson(res) {
    try {
      return await res.clone().json();
    } catch (e) {
      try { return JSON.parse(await res.clone().text()); } catch (e2) { return null; }
    }
  }

  /* ========== 原生免登录协议护航层（防 1 分钟卡顿 + 原生评论区无样式解锁）========== */
  function stripReplyDeviceParam(rawUrl) {
    if (!rawUrl) return undefined;
    const qIdx = rawUrl.indexOf('?');
    if (qIdx < 0) return undefined;
    const params = new URLSearchParams(rawUrl.slice(qIdx + 1));
    if (!params.has('x-bili-device-req-json')) return undefined;
    params.delete('x-bili-device-req-json');
    const qs = params.toString();
    return qs ? `${rawUrl.slice(0, qIdx)}?${qs}` : rawUrl.slice(0, qIdx);
  }

  function isNativeReplyRequestUrl(rawUrl) {
    if (!rawUrl) return false;
    return rawUrl.includes('/x/v2/reply/wbi/main') || rawUrl.includes('/x/v2/reply/reply');
  }

  function getGuestMid() {
    ensureFakeLoginCookie();
    const num = Number(_fakeDedeUserId);
    return Number.isFinite(num) && num > 0 ? num : 100000001;
  }

  const GUEST_NAMES = [
    '星海漫游者',
    '云端听雨声',
    '白茶清欢渡',
    '晚风拂过夏',
    '月下看烟火',
    '山海皆可平',
    '林间清风起',
    '朝暮与年岁'
  ];
  const GUEST_AVATARS = [
    'https://i0.hdslb.com/bfs/face/0c84b9f4ad546d3f20324809d45fc439a2a8ddab.jpg',
    'https://i0.hdslb.com/bfs/face/bc5ca101313d4db223c395d64779e76eb3482d60.jpg',
    'https://i0.hdslb.com/bfs/static/jinkela/long/images/512.png'
  ];
  const GUEST_VIP_LABEL_IMG = 'https://i0.hdslb.com/bfs/vip/8d4f8bfc713826a5412a0a27eaaac4d6b9ede1d9.png';
  const GUEST_VIP_LABEL_IMG_HANT = 'https://i0.hdslb.com/bfs/activity-plat/static/20220614/e369244d0b14644f5e1a06431e22a4d5/VEW8fCC0hg.png';
  let _guestProfileCache = null;

  function getGuestProfile() {
    if (_guestProfileCache) return _guestProfileCache;
    const mid = getGuestMid();
    try {
      const saved = unsafeWindow.sessionStorage?.getItem('bfq_guest_profile');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed?.uname && parsed?.face) {
          _guestProfileCache = { ...parsed, mid };
          return _guestProfileCache;
        }
      }
    } catch (e) {}
    const seed = Math.abs(Number(mid) || Date.now());
    const profile = {
      mid,
      uname: GUEST_NAMES[seed % GUEST_NAMES.length],
      face: GUEST_AVATARS[seed % GUEST_AVATARS.length]
    };
    _guestProfileCache = profile;
    try { unsafeWindow.sessionStorage?.setItem('bfq_guest_profile', JSON.stringify(profile)); } catch (e) {}
    return profile;
  }

  function buildGuestVipData() {
    const dueMs = Date.now() + 365 * 86400 * 1000;
    const label = {
      path: '',
      text: '年度大会员',
      label_theme: 'annual_vip',
      text_color: '#FFFFFF',
      bg_style: 1,
      bg_color: '#FB7299',
      border_color: '',
      use_img_label: true,
      img_label_uri_hans: '',
      img_label_uri_hant: '',
      img_label_uri_hans_static: GUEST_VIP_LABEL_IMG,
      img_label_uri_hant_static: GUEST_VIP_LABEL_IMG_HANT
    };
    return {
      dueMs,
      label,
      vip: {
        type: 2,
        status: 1,
        due_date: dueMs,
        vip_pay_type: 1,
        theme_type: 0,
        label,
        avatar_subscript: 1,
        nickname_color: '#FB7299',
        role: 3,
        avatar_subscript_url: '',
        tv_vip_status: 1,
        tv_vip_pay_type: 1,
        tv_due_date: Math.floor(dueMs / 1000)
      }
    };
  }

  function patchGuestNavJsonText(text) {
    try {
      const json = JSON.parse(text);
      if (json?.data?.isLogin === true) return text;
      const profile = getGuestProfile();
      const { dueMs, label, vip } = buildGuestVipData();
      json.code = 0;
      json.message = '0';
      json.data = Object.assign({}, json.data, {
        isLogin: true,
        is_login: true,
        mid: profile.mid,
        uname: profile.uname,
        face: profile.face,
        email_verified: 1,
        mobile_verified: 1,
        money: 666,
        moral: 70,
        is_senior_member: 1,
        level_info: { current_level: 6, current_min: 28800, current_exp: 36500, next_exp: '--' },
        official: { role: 0, title: '', desc: '', type: -1 },
        officialVerify: { type: -1, desc: '' },
        vipStatus: 1,
        vipType: 2,
        vipDueDate: dueMs,
        vip_pay_type: 1,
        vip_theme_type: 0,
        vip_label: label,
        vip_avatar_subscript: 1,
        vip_nickname_color: '#FB7299',
        vip
      });
      return JSON.stringify(json);
    } catch (e) {
      return text;
    }
  }

  let _liveManualQualityChosen = false;

  function isLivePlayInfoUrl(rawUrl) {
    if (!rawUrl) return false;
    return rawUrl.includes('/xlive/web-room/v2/index/getRoomPlayInfo')
      || rawUrl.includes('/xlive/web-room/v1/index/getRoomPlayInfo')
      || rawUrl.includes('/room/v1/Room/playUrl');
  }

  // 直播间未登录请求播放流时自动拉高至原画 qn=10000（服务端限流时会自动返回未登录可下发的最高档，用户手动切换后不再覆盖）
  function upgradeLivePlayInfoUrl(rawUrl) {
    if (!rawUrl || _liveManualQualityChosen || !isLivePlayInfoUrl(rawUrl)) return undefined;
    try {
      const u = new URL(rawUrl, location.href);
      const curQn = Number(u.searchParams.get('qn') || 0);
      if (curQn >= 10000) return undefined;
      u.searchParams.set('qn', '10000');
      if (u.pathname.includes('getRoomPlayInfo')) {
        if (!u.searchParams.get('protocol')) u.searchParams.set('protocol', '0,1');
        if (!u.searchParams.get('format')) u.searchParams.set('format', '0,1,2');
        if (!u.searchParams.get('codec')) u.searchParams.set('codec', '0,1,2');
      }
      return u.href;
    } catch (e) {
      return undefined;
    }
  }

  function patchGuestResponseByUrl(rawUrl, text) {
    if (!rawUrl || !text) return text;
    if (rawUrl.includes('/x/web-interface/nav/stat')) {
      try {
        const json = JSON.parse(text);
        if (json?.code === 0 && json?.data) return text;
        return JSON.stringify({ code: 0, message: '0', ttl: 1, data: { following: 0, follower: 0, dynamic_count: 0 } });
      } catch (e) { return text; }
    }
    if (/\/x\/web-interface\/nav(?:[?#]|$)/.test(rawUrl)) {
      return patchGuestNavJsonText(text);
    }
    if (rawUrl.includes('/x/msgfeed/unread')) {
      try {
        const json = JSON.parse(text);
        if (json?.code === 0 && json?.data) return text;
        return JSON.stringify({ code: 0, message: '0', ttl: 1, data: { at: 0, chat: 0, like: 0, reply: 0, sys_msg: 0, up: 0 } });
      } catch (e) { return text; }
    }
    if (rawUrl.includes('/x/web-interface/history/cursor')) {
      try {
        const json = JSON.parse(text);
        if (json?.code === 0 && json?.data) return text;
        return JSON.stringify({
          code: 0, message: '0', ttl: 1,
          data: { cursor: { max: 0, view_at: 0, business: '', ps: 20 }, tab: [], list: [] }
        });
      } catch (e) { return text; }
    }
    if (rawUrl.includes('/x/v3/fav/folder/created/list-all')) {
      try {
        const json = JSON.parse(text);
        if (json?.code === 0 && json?.data) return text;
        return JSON.stringify({ code: 0, message: '0', ttl: 1, data: { count: 0, list: [] } });
      } catch (e) { return text; }
    }
    if (rawUrl.includes('/x/polymer/web-dynamic/v1/feed/all/update')) {
      try {
        const json = JSON.parse(text);
        if (json?.code === 0 && json?.data) return text;
        return JSON.stringify({ code: 0, message: '0', ttl: 1, data: { update_num: 0 } });
      } catch (e) { return text; }
    }
    if (rawUrl.includes('/x/polymer/web-dynamic/v1/feed/nav')) {
      try {
        const json = JSON.parse(text);
        if (json?.code === 0 && json?.data) return text;
        return JSON.stringify({
          code: 0, message: '0', ttl: 1,
          data: { has_more: false, items: [], offset: '', update_baseline: '', update_num: 0 }
        });
      } catch (e) { return text; }
    }
    if (rawUrl.includes('/ogv/player/playview')) {
      try {
        const json = JSON.parse(text);
        const { dueMs } = buildGuestVipData();
        if (json?.data?.user_status) {
          json.data.user_status.is_login = true;
          json.data.user_status.vip_info = Object.assign({}, json.data.user_status.vip_info, {
            status: 1,
            type: 2,
            due_date: dueMs
          });
        }
        if (json?.data?.video_info) {
          json.data.video_info.need_login = 0;
          const reqKey = getPlayurlRequestKey(rawUrl);
          const isNewKey = !!(reqKey && reqKey !== _playinfoKey);
          recordPlayurlQualityCaps(json, isNewKey, true);
          if (reqKey) _playinfoKey = reqKey;
          if (hasPlayableMedia(json)) normalizePlayurlQuality(json);
        }
        return JSON.stringify(json);
      } catch (e) {}
      return text;
    }
    if (rawUrl.includes('/pgc/view/web/season/user/status')) {
      try {
        const json = JSON.parse(text);
        if (json?.code === 0 && json?.result?.login === 1) return text;
        const { dueMs } = buildGuestVipData();
        const prev = json?.result && typeof json.result === 'object' ? json.result : {};
        return JSON.stringify({
          code: 0,
          message: 'success',
          result: Object.assign({}, prev, {
            area_limit: prev.area_limit || 0,
            ban_area_show: prev.ban_area_show || 0,
            follow: prev.follow || 0,
            follow_status: prev.follow_status || 0,
            login: 1,
            pay: prev.pay || 0,
            pay_pack_paid: prev.pay_pack_paid || 0,
            sponsor: prev.sponsor || 0,
            vip_info: Object.assign({}, prev.vip_info, {
              due_date: dueMs,
              real_vip: true,
              status: 1,
              type: 2
            })
          })
        });
      } catch (e) { return text; }
    }
    if (rawUrl.includes('/xlive/web-ucenter/user/get_user_info')) {
      try {
        const json = JSON.parse(text);
        if (json?.code === 0 && json?.data?.uid) return text;
        const profile = getGuestProfile();
        return JSON.stringify({
          code: 0,
          message: '0',
          ttl: 1,
          data: {
            uid: profile.mid,
            uname: profile.uname,
            face: profile.face,
            billCoin: 666,
            silver: 0,
            gold: 0,
            achieve: 0,
            vip: 1,
            svip: 1,
            user_level: 6,
            user_next_level: 6,
            user_intimacy: 0,
            user_next_intimacy: 0,
            is_level_top: 0,
            user_level_rank: '>50000',
            user_charged: 0,
            identification: 1
          }
        });
      } catch (e) { return text; }
    }
    if (rawUrl.includes('/User/getUserInfo')) {
      try {
        const json = JSON.parse(text);
        if (json?.code === 'REPONSE_OK' && json?.data?.uid) return text;
        const profile = getGuestProfile();
        return JSON.stringify({
          code: 'REPONSE_OK',
          msg: 'success',
          message: 'success',
          data: {
            uid: profile.mid,
            uname: profile.uname,
            face: profile.face,
            billCoin: 666,
            silver: 0,
            gold: 0,
            vip: 1,
            svip: 1,
            user_level: 6,
            user_next_level: 6,
            user_intimacy: 0,
            user_next_intimacy: 0,
            user_level_rank: '>50000',
            is_level_top: 0,
            identification: 1
          }
        });
      } catch (e) { return text; }
    }
    if (rawUrl.includes('/x/web-interface/relation?')) {
      try {
        const json = JSON.parse(text);
        if (json?.code === 0 && json?.data) return text;
        return JSON.stringify({
          code: 0, message: '0', ttl: 1,
          data: {
            relation: { mid: 0, attribute: 0, mtime: 0, tag: null, special: 0 },
            be_relation: { mid: 0, attribute: 0, mtime: 0, tag: null, special: 0 }
          }
        });
      } catch (e) { return text; }
    }
    if (rawUrl.includes('/x/web-interface/archive/relation')) {
      try {
        const json = JSON.parse(text);
        if (json?.code === 0 && json?.data) return text;
        return JSON.stringify({
          code: 0, message: '0', ttl: 1,
          data: { attention: false, favorite: false, season_fav: false, like: false, dislike: false, coin: 0 }
        });
      } catch (e) { return text; }
    }
    if (rawUrl.includes('/x/space/v2/myinfo')) {
      try {
        const json = JSON.parse(text);
        if (json?.code === 0 && json?.data?.profile) return text;
        const profile = getGuestProfile();
        const { vip } = buildGuestVipData();
        return JSON.stringify({
          code: 0, message: '0', ttl: 1,
          data: {
            profile: {
              mid: profile.mid, name: profile.uname, sex: '保密',
              face: profile.face,
              sign: '', rank: 10000, level: 6, jointime: 0, moral: 70, silence: 0,
              email_status: 0, tel_status: 1, identification: 0,
              vip,
              official: { role: 0, title: '', desc: '', type: -1 },
              is_tourist: 0, is_fake_account: 0, is_senior_member: 1
            },
            level_exp: { current_level: 6, current_min: 28800, current_exp: 36500, next_exp: '--' },
            coins: 666, following: 0, follower: 0
          }
        });
      } catch (e) { return text; }
    }
    if (!options.enableProtocolUnlock && isPlayerV2Url(rawUrl)) {
      try {
        const json = JSON.parse(text);
        if (!json?.data) return text;
        const data = json.data;
        // 试用模式下保留 login_mid=0 让播放器正常触发「试看30秒」，同时解除字幕登录标记
        if (data.need_login_subtitle != null) data.need_login_subtitle = false;
        if (!data.level_info) data.level_info = {};
        if (!data.level_info.current_level || data.level_info.current_level < 1) {
          data.level_info.current_level = 6;
        }
        if ('answer_status' in data && data.answer_status === 0) data.answer_status = 1;
        return JSON.stringify(json);
      } catch (e) { return text; }
    }
    return text;
  }

  const NAV_EXACT_RE = /\/x\/web-interface\/nav(?:[?#]|$)/;
  function isGuestResponseRewriteUrl(rawUrl) {
    if (!rawUrl) return false;
    return NAV_EXACT_RE.test(rawUrl)
      || rawUrl.includes('/x/web-interface/nav/stat')
      || (!options.enableProtocolUnlock && isPlayerV2Url(rawUrl))
      || rawUrl.includes('/x/msgfeed/unread')
      || rawUrl.includes('/x/web-interface/history/cursor')
      || rawUrl.includes('/x/v3/fav/folder/created/list-all')
      || rawUrl.includes('/x/polymer/web-dynamic/v1/feed/all/update')
      || rawUrl.includes('/x/polymer/web-dynamic/v1/feed/nav')
      || rawUrl.includes('/ogv/player/playview')
      || rawUrl.includes('/pgc/view/web/season/user/status')
      || rawUrl.includes('/xlive/web-ucenter/user/get_user_info')
      || rawUrl.includes('/User/getUserInfo')
      || rawUrl.includes('/x/web-interface/relation?')
      || rawUrl.includes('/x/web-interface/archive/relation')
      || rawUrl.includes('/x/space/v2/myinfo');
  }

  // 假登录态下点击顶栏「退出登录」时清理假 cookie 并跳转真登录页，不阻挡用户自行登录
  let guestLogoutRedirectInstalled = false;
  function installGuestLogoutRedirect() {
    if (guestLogoutRedirectInstalled) return;
    guestLogoutRedirectInstalled = true;
    const isLogoutClick = (start) => {
      let el = start;
      for (let i = 0; el && i < 6; i++, el = el.parentElement) {
        const cls = typeof el.className === 'string' ? el.className : '';
        if (/(^|[\s_-])logout/i.test(cls)) return true;
        const href = el.getAttribute?.('href') || '';
        if (/login\/exit/i.test(href)) return true;
        if ((el.textContent || '').trim() === '退出登录') return true;
      }
      return false;
    };
    document.addEventListener('click', (e) => {
      try {
        if (isBilibiliLoggedIn() || !isLogoutClick(e.target)) return;
        e.preventDefault();
        e.stopImmediatePropagation?.();
        clearFakeLoginCookie();
        const loginUrl = 'https://passport.bilibili.com/login?gourl=' + encodeURIComponent(location.href);
        try { (unsafeWindow.top || unsafeWindow).location.href = loginUrl; } catch (err) { location.href = loginUrl; }
      } catch (err) {}
    }, true);
  }

  let guestProtocolLayerInstalled = false;
  function installGuestProtocolLayer() {
    if (guestProtocolLayerInstalled || !shouldEnableGuestSessionSpoof()) return;
    guestProtocolLayerInstalled = true;

    ensureFakeLoginCookie();
    installGuestLogoutRedirect();
    // 浏览器后退/前进触发 BFCache 恢复时确保模拟登录态不丢失
    try {
      window.addEventListener('pageshow', () => {
        if (!isBilibiliLoggedIn() && shouldEnableGuestSessionSpoof()) {
          ensureFakeLoginCookie();
        }
      });
    } catch (e) {}
    // 隐藏假 cookie 访问个别鉴权接口时瞬时闪出的「账号未登录」红 toast
    addStyle('.van-message.van-message-error{display:none!important}');

    const useNativeReplyUnlock = shouldUseNativeCommentUnlock();

    /* ---- fetch 链 ---- */
    const originFetch = unsafeWindow.fetch?.bind(unsafeWindow) || nativePageFetch;
    if (originFetch) {
      unsafeWindow.fetch = async function (input, init) {
        let rawUrl = typeof input === 'string' ? input : (input?.url ?? '');

        // 修复 B 站未登录搜索页热搜接口少斜杠的官方 URL 拼接 bug
        if (rawUrl && rawUrl.includes('/api.bilibili.comx/web-interface/search')) {
          const fixedUrl = rawUrl.replace(/\.com(?!\/)/, '.com/');
          return originFetch(fixedUrl, init);
        }

        // 直播间播放流请求自动拉高至原画 qn=10000
        if (PAGE_RE.live.test(location.href) && options.enableProtocolUnlock) {
          const upgradedLiveUrl = upgradeLivePlayInfoUrl(rawUrl);
          if (upgradedLiveUrl) {
            return originFetch(upgradedLiveUrl, init);
          }
        }

        // 首页推荐流走匿名请求，避免携带无签名伪造 DedeUserID 触发异常或遮罩
        if (isAnonymousFeedUrl(rawUrl)) {
          if (typeof Request !== 'undefined' && input instanceof Request) {
            return originFetch(new Request(input, { credentials: 'omit' }), init);
          }
          const nextInit = { ...(init || {}), credentials: 'omit' };
          return originFetch(input, nextInit);
        }

        // 原生评论接口走匿名请求，且子评论去掉 x-bili-device-req-json 以修复翻页
        if (useNativeReplyUnlock && isNativeReplyRequestUrl(rawUrl)) {
          const strippedUrl = rawUrl.includes('/x/v2/reply/reply') ? stripReplyDeviceParam(rawUrl) : undefined;
          if (typeof Request !== 'undefined' && input instanceof Request && !strippedUrl) {
            return originFetch(new Request(input, { credentials: 'omit' }), init);
          }
          const nextInit = { ...(init || {}), credentials: 'omit' };
          return originFetch(strippedUrl || input, nextInit);
        }

        if (isGuestResponseRewriteUrl(rawUrl)) {
          let res;
          try {
            res = await originFetch(input, init);
            const text = await res.clone().text();
            if (rawUrl.includes('/ogv/player/playview') && options.enableProtocolUnlock) {
              try {
                const json = JSON.parse(text);
                patchBangumiUserStatus(json);
                if (json?.data?.video_info) {
                  json.data.video_info.need_login = 0;
                  await upgradePgcPlayurlWithUgc(json, rawUrl);
                  const reqKey = getPlayurlRequestKey(rawUrl);
                  const isNewKey = !!(reqKey && reqKey !== _playinfoKey);
                  recordPlayurlQualityCaps(json, isNewKey, true);
                  if (reqKey) _playinfoKey = reqKey;
                  if (hasPlayableMedia(json)) normalizePlayurlQuality(json);
                }
                return createReusableJsonResponse(JSON.stringify(json), res);
              } catch (e) {}
            }
            const patched = patchGuestResponseByUrl(rawUrl, text);
            if (patched === text) return res;
            return createReusableJsonResponse(patched, res);
          } catch (e) {
            if (res) return res;
            throw e;
          }
        }

        return originFetch(input, init);
      };
    }

    /* ---- XHR 链 ---- */
    const XHR = unsafeWindow.XMLHttpRequest;
    if (!XHR || XHR.prototype.__bfqGuestPatched) return;
    XHR.prototype.__bfqGuestPatched = true;

    const originOpen = XHR.prototype.open;
    const originSend = XHR.prototype.send;

    XHR.prototype.open = function (method, url, ...rest) {
      let rawUrl = typeof url === 'string' ? url : (url?.url ?? '');
      if (rawUrl && rawUrl.includes('/api.bilibili.comx/web-interface/search')) {
        rawUrl = rawUrl.replace(/\.com(?!\/)/, '.com/');
      }
      if (PAGE_RE.live.test(location.href) && options.enableProtocolUnlock) {
        const upgradedLiveUrl = upgradeLivePlayInfoUrl(rawUrl);
        if (upgradedLiveUrl) rawUrl = upgradedLiveUrl;
      }
      if (useNativeReplyUnlock && rawUrl.includes('/x/v2/reply/reply')) {
        const stripped = stripReplyDeviceParam(rawUrl);
        if (stripped) rawUrl = stripped;
      }
      this.__bfqGuestUrl = rawUrl;
      return originOpen.call(this, method, rawUrl || url, ...rest);
    };

    XHR.prototype.send = function (...args) {
      const rawUrl = this.__bfqGuestUrl || '';
      if (isAnonymousFeedUrl(rawUrl)) {
        try { this.withCredentials = false; } catch (e) {}
        return originSend.apply(this, args);
      }
      if (useNativeReplyUnlock && isNativeReplyRequestUrl(rawUrl)) {
        try { this.withCredentials = false; } catch (e) {}
        return originSend.apply(this, args);
      }

      if (isGuestResponseRewriteUrl(rawUrl)) {
        try {
          const xhr = this;
          let patchedOnce = false;
          const applyPatch = () => {
            if (patchedOnce || xhr.readyState !== 4) return;
            patchedOnce = true;
            try {
              const rawValue = xhr.responseType === 'json' ? xhr.response : xhr.responseText;
              const text = typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue || {});
              if (!text) return;
              const patched = patchGuestResponseByUrl(rawUrl, text);
              if (patched === text) return;
              const asJson = (() => { try { return JSON.parse(patched); } catch (e) { return patched; } })();
              const descriptors = {
                response: { get: () => xhr.responseType === 'json' ? asJson : patched, configurable: true }
              };
              if (xhr.responseType !== 'json') {
                descriptors.responseText = { get: () => patched, configurable: true };
              }
              Object.defineProperties(xhr, descriptors);
            } catch (e) {}
          };
          xhr.addEventListener('readystatechange', applyPatch, true);
          xhr.addEventListener('load', applyPatch, true);
          const prevOrsc = xhr.onreadystatechange;
          xhr.onreadystatechange = function (...a) {
            applyPatch();
            if (typeof prevOrsc === 'function') return prevOrsc.apply(this, a);
          };
          const prevOnload = xhr.onload;
          xhr.onload = function (...a) {
            applyPatch();
            if (typeof prevOnload === 'function') return prevOnload.apply(this, a);
          };
        } catch (e) {}
      }

      return originSend.apply(this, args);
    };
  }

  // 直播间最高可用画质自动切换（优先原画 10000，若服务端未登录限制则自动回退到服务端开放的最高档）
  let liveQualityUnlockInstalled = false;
  function installLiveQualityUnlock() {
    if (liveQualityUnlockInstalled || !PAGE_RE.live.test(location.href) || !options.enableProtocolUnlock || isBilibiliLoggedIn()) return;
    liveQualityUnlockInstalled = true;

    // 监听用户手动点击直播清晰度选项，尊重用户选择
    document.addEventListener('click', (e) => {
      const qEl = e.target?.closest?.('.quality-it, .quality-wrap .list-it, [class*="quality-item"]');
      if (qEl) _liveManualQualityChosen = true;
    }, true);

    const pickHighestLiveQn = (candidates) => {
      if (!Array.isArray(candidates) || !candidates.length) return 0;
      const nums = candidates.map(item => Number(item && typeof item === 'object' ? (item.qn ?? item.quality ?? item.value) : item))
        .filter(v => Number.isFinite(v) && v > 0);
      return nums.length ? Math.max(...nums) : 0;
    };

    let switchedOnce = false;
    const trySwitchLiveBestQuality = () => {
      if (_liveManualQualityChosen || switchedOnce) return;
      try {
        const lp = unsafeWindow.livePlayer;
        if (!lp || typeof lp.getPlayerInfo !== 'function' || typeof lp.switchQuality !== 'function') return;
        const info = lp.getPlayerInfo() || {};
        const curQn = Number(info.quality || info.qn || 0);
        const candidates = info.qualityCandidates || info.qualityList || [];
        const bestQn = pickHighestLiveQn(candidates) || 10000;
        if (curQn > 0 && curQn >= bestQn) {
          switchedOnce = true;
          return;
        }
        switchedOnce = true;
        Promise.resolve(lp.switchQuality(String(bestQn))).catch(() => {
          // 若原画受未登录服务端限制，尝试回退到蓝光 400 / 超清 250
          const fallbacks = [400, 250].filter(q => q < bestQn && q > curQn);
          if (fallbacks.length) {
            Promise.resolve(lp.switchQuality(String(fallbacks[0]))).catch(() => {});
          }
        });
      } catch (e) {}
    };

    const timer = setInterval(() => {
      trySwitchLiveBestQuality();
      if (switchedOnce || _liveManualQualityChosen) clearInterval(timer);
    }, 1000);
    setTimeout(() => clearInterval(timer), 25000);
  }

  function installPlayurlUnlock() {
    if (!options.enableProtocolUnlock) return;
    if (!isPlaybackPage()) return;
    if (isBilibiliLoggedIn()) return;
    if (playurlUnlockInstalled) return;
    playurlUnlockInstalled = true;

    ensureFakeLoginCookie();
    patchPlayerProfileQuality();
    clearPlayinfoSSR();
    installBangumiSsrUnlock();
    installSpaPlayinfoReset();

    const fetchPlayurlJson = async (rawUrl, useTryLook) => {
      const signed = await buildPlayurlUrl(rawUrl, useTryLook);
      const res = await nativePageFetch(signed, { credentials: 'include', method: 'GET' });
      const json = await parseFetchResponseJson(res);
      return { res, json };
    };

    /* ---- fetch 链 ---- */
    const originFetch = unsafeWindow.fetch?.bind(unsafeWindow) || nativePageFetch;
    if (originFetch) {
      unsafeWindow.fetch = async function(input, init) {
        let rawUrl = typeof input === 'string' ? input : (input?.url ?? '');

        // 安全改写 player/wbi/v2：可多次读取 body，避免顶栏二次消费失败
        if (isPlayerV2Url(rawUrl)) {
          let res;
          try {
            ensureFakeLoginCookie();
            res = await originFetch(input, init);
            const text = await res.clone().text();
            const patched = patchPlayerV2JsonText(text);
            if (patched === text) return res;
            return createReusableJsonResponse(patched, res);
          } catch (e) {
            if (res) return res;
            throw e;
          }
        }

        if (!isPlayurlRequestUrl(rawUrl)) {
          return originFetch(input, init);
        }

        try {
          const requestGeneration = _videoGeneration;
          const url = new URL(rawUrl, location.href);
          if (url.hostname !== 'api.bilibili.com') return originFetch(input, init);

          const reqKey = getPlayurlRequestKey(rawUrl);
          // 切到新 aid/cid 时先清旧缓存，防止串流
          if (reqKey && _playinfoKey && reqKey !== _playinfoKey) {
            _playinfoCache = null;
            _playinfoKey = '';
            resetQualityCapState();
          }
          ensureFakeLoginCookie();
          patchPlayerProfileQuality();

          let { json: json1 } = await fetchPlayurlJson(rawUrl, true);
          if (isPgcPlayurlUrl(rawUrl) && json1?.code === 0) {
            await upgradePgcPlayurlWithUgc(json1, rawUrl);
            if (hasPlayableMedia(json1)) {
              json1 = normalizePlayurlQuality(json1);
              if (requestGeneration === _videoGeneration) {
                writePlayinfo(json1, reqKey, requestGeneration, false);
              }
              if (requestGeneration !== _videoGeneration) return originFetch(input, init);
              return createReusableJsonResponse(JSON.stringify(json1));
            }
          }
          if (hasPlayableMedia(json1) && !isTrialOnlyPlayurl(json1)) {
            json1 = normalizePlayurlQuality(json1);
            if (requestGeneration === _videoGeneration) {
              writePlayinfo(json1, reqKey, requestGeneration, false);
            }
            if (requestGeneration !== _videoGeneration) return originFetch(input, init);
            return createReusableJsonResponse(JSON.stringify(json1));
          }

          console.warn('[Bilibili脚本] try_look 未达目标画质，重试 qn=' + getEffectiveTargetQn());
          const { json: json2 } = await fetchPlayurlJson(rawUrl, false);
          let pick = pickPlayablePlayurl(json1, json2);
          if (pick) pick = normalizePlayurlQuality(pick);
          if (pick && requestGeneration === _videoGeneration) {
            writePlayinfo(pick, reqKey, requestGeneration, false);
          }
          if (!pick) return originFetch(input, init);
          if (requestGeneration !== _videoGeneration) return originFetch(input, init);
          return createReusableJsonResponse(JSON.stringify(pick));
        } catch (e) {
          console.warn('[Bilibili脚本] playurl 解锁失败，回退:', e);
          return originFetch(input, init);
        }
      };
    }

    /* ---- XHR 链 ---- */
    const XHR = unsafeWindow.XMLHttpRequest;
    if (!XHR || XHR.prototype.__bfqPlayurlPatched) return;
    XHR.prototype.__bfqPlayurlPatched = true;

    const originOpen = XHR.prototype.open;
    const originSend = XHR.prototype.send;

    XHR.prototype.open = function(method, url, ...rest) {
      this.__bfqPlayurlUrl = typeof url === 'string' ? url : (url?.url ?? '');
      this.__bfqPlayurlMethod = method;
      return originOpen.call(this, method, url, ...rest);
    };

    XHR.prototype.send = function(...args) {
      const rawUrl = this.__bfqPlayurlUrl;

      // XHR 改写 player/wbi/v2：在业务回调前改写 response（捕获阶段优先）
      if (isPlayerV2Url(rawUrl)) {
        try {
          ensureFakeLoginCookie();
          const xhr = this;
          let patchedOnce = false;
          const applyPatch = () => {
            if (patchedOnce || xhr.readyState !== 4) return;
            patchedOnce = true;
            try {
              const rawValue = xhr.responseType === 'json' ? xhr.response : xhr.responseText;
              const text = typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue || {});
              if (!text) return;
              const patched = patchPlayerV2JsonText(text);
              if (patched === text) return;
              const asJson = (() => { try { return JSON.parse(patched); } catch (e) { return patched; } })();
              const descriptors = {
                response: { get: () => xhr.responseType === 'json' ? asJson : patched, configurable: true }
              };
              if (xhr.responseType !== 'json') {
                descriptors.responseText = { get: () => patched, configurable: true };
              }
              Object.defineProperties(xhr, descriptors);
            } catch (e) {}
          };
          // 捕获阶段先于页面监听器
          xhr.addEventListener('readystatechange', applyPatch, true);
          xhr.addEventListener('load', applyPatch, true);
          const prevOrsc = xhr.onreadystatechange;
          xhr.onreadystatechange = function (...a) {
            applyPatch();
            if (typeof prevOrsc === 'function') return prevOrsc.apply(this, a);
          };
          const prevOnload = xhr.onload;
          xhr.onload = function (...a) {
            applyPatch();
            if (typeof prevOnload === 'function') return prevOnload.apply(this, a);
          };
        } catch (e) {}
        return originSend.apply(this, args);
      }

      if (!isPlayurlRequestUrl(rawUrl)) {
        return originSend.apply(this, args);
      }

      const xhr = this;
      const requestGeneration = _videoGeneration;
      (async () => {
        try {
          const url = new URL(rawUrl, location.href);
          if (url.hostname !== 'api.bilibili.com') {
            return originSend.apply(xhr, args);
          }

          const reqKey = getPlayurlRequestKey(rawUrl);
          if (reqKey && _playinfoKey && reqKey !== _playinfoKey) {
            _playinfoCache = null;
            _playinfoKey = '';
            resetQualityCapState();
          }
          ensureFakeLoginCookie();
          patchPlayerProfileQuality();

          let { json } = await fetchPlayurlJson(rawUrl, true);
          if (isPgcPlayurlUrl(rawUrl) && json?.code === 0) {
            await upgradePgcPlayurlWithUgc(json, rawUrl);
          } else if (isTrialOnlyPlayurl(json)) {
            console.warn('[Bilibili脚本] XHR try_look 未达目标画质，重试');
            let json2;
            ({ json: json2 } = await fetchPlayurlJson(rawUrl, false));
            json = pickPlayablePlayurl(json, json2);
          }
          if (!hasPlayableMedia(json)) {
            console.warn('[Bilibili脚本] XHR playurl 未获得有效媒体流，回退原请求');
            return originSend.apply(xhr, args);
          }
          json = normalizePlayurlQuality(json);
          if (requestGeneration !== _videoGeneration) return originSend.apply(xhr, args);
          writePlayinfo(json, reqKey, requestGeneration, false);
          emitXhrFakeResponse(xhr, json);
        } catch (e) {
          console.warn('[Bilibili脚本] XHR playurl 解锁失败:', e);
          try { originSend.apply(xhr, args); } catch (e2) {}
        }
      })();
    };
  }

  function installLiveAreaUnlock() {
    if (!options.enableLiveAreaUnlock || !PAGE_RE.live.test(location.href) || isBilibiliLoggedIn()) return;

    const NativeResponse = unsafeWindow.Response || Response;
    const originFetch = unsafeWindow.fetch?.bind(unsafeWindow);
    if (originFetch) {
      unsafeWindow.fetch = async function(input, init) {
        const rawUrl = typeof input === 'string' ? input : input?.url;
        const fallback = getLiveAreaFallbackUrl(rawUrl);
        if (!fallback) return originFetch(input, init);

        const result = await resolveLiveAreaJson(originFetch, fallback, input, init);
        return result.response || createLiveAreaJsonResponse(result.json, NativeResponse);
      };
    }

    const XHR = unsafeWindow.XMLHttpRequest;
    if (!XHR || XHR.prototype.__bfqLiveAreaPatched) return;
    XHR.prototype.__bfqLiveAreaPatched = true;

    const fakeStates = new WeakMap();
    const originOpen = XHR.prototype.open;
    const originSend = XHR.prototype.send;
    const originSetRequestHeader = XHR.prototype.setRequestHeader;
    const originGetResponseHeader = XHR.prototype.getResponseHeader;
    const originGetAllResponseHeaders = XHR.prototype.getAllResponseHeaders;

    const nativeGetters = {};
    ['readyState', 'status', 'statusText', 'response', 'responseText', 'responseURL'].forEach((prop) => {
      nativeGetters[prop] = Object.getOwnPropertyDescriptor(XHR.prototype, prop)?.get;
    });

    const emit = (xhr, type) => {
      const event = new unsafeWindow.Event(type);
      xhr.dispatchEvent(event);
    };

    const setReadyState = (xhr, state, readyState) => {
      state.readyState = readyState;
      emit(xhr, 'readystatechange');
    };

    XHR.prototype.open = function(method, url, async = true) {
      const fallback = getLiveAreaFallbackUrl(url);
      if (!fallback || async === false) return originOpen.apply(this, arguments);

      originOpen.apply(this, arguments);

      fakeStates.set(this, {
        matched: true,
        method,
        url: String(url),
        fallback,
        async: true,
        headers: {},
        readyState: 1,
        status: 0,
        statusText: '',
        response: null,
        responseText: '',
        responseURL: fallback.url,
        responseHeaders: 'content-type: application/json; charset=utf-8\r\n'
      });
    };

    XHR.prototype.setRequestHeader = function(name, value) {
      const state = fakeStates.get(this);
      if (state?.matched) {
        state.headers[name] = value;
        return;
      }
      return originSetRequestHeader.apply(this, arguments);
    };

    XHR.prototype.send = function(body) {
      const state = fakeStates.get(this);
      if (!state?.matched || state.async === false) return originSend.apply(this, arguments);

      emit(this, 'loadstart');
      setReadyState(this, state, 2);

      resolveLiveAreaJson(originFetch, state.fallback, state.url, {
        method: state.method || 'GET',
        headers: state.headers,
        credentials: this.withCredentials ? 'include' : 'same-origin'
      })
        .then(({ json }) => {
          state.status = 200;
          state.statusText = 'OK';
          state.responseText = JSON.stringify(json);
          state.response = this.responseType === 'json' ? json : state.responseText;
          setReadyState(this, state, 4);
          emit(this, 'load');
          emit(this, 'loadend');
        })
        .catch((err) => {
          state.status = 0;
          state.statusText = String(err);
          setReadyState(this, state, 4);
          emit(this, 'error');
          emit(this, 'loadend');
        });
    };

    XHR.prototype.getResponseHeader = function(name) {
      const state = fakeStates.get(this);
      if (state?.matched) return String(name).toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null;
      return originGetResponseHeader.apply(this, arguments);
    };

    XHR.prototype.getAllResponseHeaders = function() {
      const state = fakeStates.get(this);
      if (state?.matched) return state.responseHeaders;
      return originGetAllResponseHeaders.apply(this, arguments);
    };

    ['readyState', 'status', 'statusText', 'response', 'responseText', 'responseURL'].forEach((prop) => {
      if (!nativeGetters[prop]) return;
      Object.defineProperty(XHR.prototype, prop, {
        configurable: true,
        get() {
          const state = fakeStates.get(this);
          if (state?.matched) return state[prop];
          return nativeGetters[prop].call(this);
        }
      });
    });
  }

  // 原生评论区防重复输入框/占位符（穿透 Shadow DOM 去重，保留 B 站官方原生样式）
  let nativeCommentBoxDedupeInstalled = false;
  function dedupeNativeCommentBoxInRoot(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const dedupeList = (nodes) => {
      const visible = [...nodes].filter(el => el && el.nodeType === 1);
      if (visible.length <= 1) return;
      visible.slice(1).forEach(el => {
        el.style.setProperty('display', 'none', 'important');
      });
    };

    // 同一容器下若出现多个富文本输入框或占位符节点，仅保留第一个
    dedupeList(root.querySelectorAll('bili-comment-rich-textarea'));
    dedupeList(root.querySelectorAll('.brt-root'));
    dedupeList(root.querySelectorAll('.brt-placeholder, [class*="placeholder"]'));

    // 兜底：同级节点若出现两行完全相同的占位文案（如两行「尊重是评论打动人心的入场券」）
    const textBuckets = new Map();
    root.querySelectorAll('div, span, p').forEach(el => {
      if (el.children && el.children.length > 0) return;
      const txt = (el.textContent || '').trim();
      if (!txt || txt.length > 40) return;
      if (!/入场券|热评|评论|友善/.test(txt)) return;
      const key = `${txt}`;
      const list = textBuckets.get(key) || [];
      list.push(el);
      textBuckets.set(key, list);
    });
    textBuckets.forEach(list => {
      if (list.length > 1) dedupeList(list);
    });

    // 若同时存在原生 placeholder 属性与 .brt-placeholder 节点，隐藏伪元素占位避免双行重叠
    if (root.querySelector('.brt-placeholder, [class*="placeholder"]') && !root.querySelector('style[data-bfq-dedupe]')) {
      try {
        const st = document.createElement('style');
        st.dataset.bfqDedupe = '1';
        st.textContent = '.brt-placeholder + .brt-placeholder, [placeholder]:empty::before, [data-placeholder]:empty::before { display: none !important; }';
        root.appendChild(st);
      } catch (e) {}
    }

    root.querySelectorAll('*').forEach(el => {
      if (el.shadowRoot) dedupeNativeCommentBoxInRoot(el.shadowRoot);
    });
  }

  function installNativeCommentBoxDedupe() {
    if (nativeCommentBoxDedupeInstalled) return;
    nativeCommentBoxDedupeInstalled = true;
    const sweep = () => {
      try {
        document.querySelectorAll('bili-comments, bili-comment-box').forEach(host => {
          if (host.shadowRoot) dedupeNativeCommentBoxInRoot(host.shadowRoot);
        });
      } catch (e) {}
    };
    sweep();
    setTimeout(sweep, 800);
    setTimeout(sweep, 2000);
    setInterval(sweep, 3000);
  }

  function initCommentModule() {
    if (!options.enableCommentUnlock) return;
    if (!isCommentDetailPage()) return;
    if (isBilibiliLoggedIn()) return;
    installNativeCommentBoxDedupe();
    console.log('[评论模块] 已启用原生评论区解锁（保持官方样式）');
  }

  /* ========== 1. 主模块安装 ========== */

  // 真实鉴权页（登录页/历史记录/账号设置等）仅清理残留伪造 DedeUserID 后直接退出，绝不拦截登录弹窗或伪造登录态
  if (isRealAuthRequiredPage()) {
    clearFakeLoginCookie();
  } else {
    suppressAdblockTips();
    installMiniLoginScriptBlocker();
    installRcmdLoginGuard();
    installGuestProtocolLayer();
    installLiveAreaUnlock();
    installLiveQualityUnlock();
    installPlayurlUnlock();
    installAlwaysQualityGuard();
    installManualQualityListener();
    setupDynamicCommentBtnModifier();

    /* ========== 初始化评论模块 ========== */
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initCommentModule);
    } else {
      initCommentModule();
    }

    // 倍速控制属于通用播放器功能，登录与未登录状态都安装。
    installPlaybackRateController();
  }

  /* ========== 1. 如果已登录或处于真实鉴权页直接退出 ========== */
  if (isBilibiliLoggedIn() || isRealAuthRequiredPage()) return;

  /* ========== 2. 阻止登录弹窗 / 自动暂停 ========== */

  /* 2-1 登录遮罩 / 弹窗选择器 */
  const LOGIN_MASK_SELECTOR = [
    '.bili-mini-mask',
    '.bili-mini-login-mask',
    '.mini-login-mask',
    '.bili-login-v2-mask',
    '.login-panel-mask',
    '.v-popover-wrap .login-panel-popover',
    '[class*="login-mask"]',
    '[class*="mini-login-mask"]'
  ].join(',');

  const LOGIN_POPUP_SELECTOR = [
    '.bili-mini-login',
    '.bili-mini-login-window',
    '.mini-login',
    '.bili-login-v2-container',
    '.passport-login-pop',
    '.passport-login-container',
    '.login-panel-popover',
    '.bili-mini-login-right-panel',
    '.login-panel',
    '[class*="mini-login"]',
    '[class*="login-panel"]'
  ].join(',');

  const PLAYER_LOGIN_SELECTOR = [
    '.passport-login-tip-container',
    '.login-tip',
    '.bpx-player-toast-confirm-login',
    '.bpx-player-ending-content-login',
    '.bpx-player-guide-login',
    '.bpx-player-login-tip',
    '[class*="login-tip"]'
  ].join(',');

  /* 2-2 CSS：顶栏最高层级 + 更广登录层隐藏（不覆盖 position，避免破坏吸顶 fixed 与搜索下拉 absolute） */
  addStyle(`
    .bili-header, #bili-header-container, .bili-header__bar, #biliMainHeader, .fixed-header {
      z-index: 100001 !important;
      pointer-events: auto !important; visibility: visible !important; opacity: 1 !important;
    }
    .bili-header .center-search-container, .bili-header .nav-search, .bili-header .nav-search-input,
    .bili-header .search-panel, .bili-header .search-panel-popover {
      z-index: 100002 !important;
      pointer-events: auto !important; visibility: visible !important; opacity: 1 !important;
    }
    /* 网页全屏时播放器 z-index 为 100000，顶栏需让出层级，否则会盖住播放器（#31）；:has 单独成组，避免不支持时整组失效 */
    body.webscreen-fix .bili-header,
    body.webscreen-fix #bili-header-container,
    body.webscreen-fix .bili-header__bar,
    body.webscreen-fix #biliMainHeader,
    body.webscreen-fix .fixed-header,
    body.webscreen-fix .bili-header .center-search-container,
    body.webscreen-fix .bili-header .nav-search,
    body.webscreen-fix .bili-header .nav-search-input,
    body.webscreen-fix .bili-header .search-panel,
    body.webscreen-fix .bili-header .search-panel-popover {
      z-index: auto !important;
    }
    body:has(.bpx-player-container[data-screen="web"]) .bili-header,
    body:has(.bpx-player-container[data-screen="web"]) #bili-header-container,
    body:has(.bpx-player-container[data-screen="web"]) .bili-header__bar,
    body:has(.bpx-player-container[data-screen="web"]) #biliMainHeader,
    body:has(.bpx-player-container[data-screen="web"]) .fixed-header,
    body:has(.bpx-player-container[data-screen="web"]) .bili-header .center-search-container,
    body:has(.bpx-player-container[data-screen="web"]) .bili-header .nav-search,
    body:has(.bpx-player-container[data-screen="web"]) .bili-header .nav-search-input,
    body:has(.bpx-player-container[data-screen="web"]) .bili-header .search-panel,
    body:has(.bpx-player-container[data-screen="web"]) .bili-header .search-panel-popover {
      z-index: auto !important;
    }
    .bili-mini-mask, .bili-mini-login-mask, .mini-login-mask, .bili-login-v2-mask,
    .login-panel-mask, [class*="login-mask"], [class*="mini-login-mask"],
    .bili-mini-login, .bili-mini-login-window, .bili-mini-login-wrapper, .bili-mini-login-right-panel,
    .bili-login-v2-container, .passport-login-pop, .passport-login-container,
    body > .mini-login, body > .login-panel-popover, body > .login-panel,
    .bpx-player-container .passport-login-tip-container,
    .bpx-player-container .login-tip,
    .bpx-player-container .bpx-player-guide-login,
    .bpx-player-container .bpx-player-login-tip {
      display: none !important; pointer-events: none !important;
      opacity: 0 !important; visibility: hidden !important;
    }
  `);

  // 2-3 兜底：DOM MutationObserver 处理仍漏出的弹窗
  const LOGIN_PROMPT_TEXT_RE = /登录(?:后)?可完整播放|登录(?:后)?免费看|登录后即可观看/;

  const unlockScrollIfBlocked = () => {
    try {
      if (document.body?.style?.overflow === 'hidden') document.body.style.overflow = '';
      if (document.documentElement?.style?.overflow === 'hidden') document.documentElement.style.overflow = '';
    } catch (e) {}
  };

  const hideElement = (el) => {
    if (!el || el.nodeType !== 1 || el.dataset?.bfqLoginHidden === '1') return;
    if (el.dataset) el.dataset.bfqLoginHidden = '1';
    el.style.setProperty('display', 'none', 'important');
    el.style.setProperty('pointer-events', 'none', 'important');
    el.style.setProperty('opacity', '0', 'important');
    el.style.setProperty('visibility', 'hidden', 'important');
    unlockScrollIfBlocked();
  };

  const isInHeader = (el) => !!el.closest?.(
    '.bili-header, #bili-header-container, .bili-header__bar, #biliMainHeader, .fixed-header'
  );

  const isLoginPromptDialog = (el) => {
    if (!el || el.nodeType !== 1 || isInHeader(el)) return false;
    if (el.closest?.('.header-login-entry, .header-avatar-wrap, .right-entry, #qp-panel')) return false;
    const text = (el.textContent || '').trim();
    if (!text || text.length > 400 || !LOGIN_PROMPT_TEXT_RE.test(text)) return false;
    return !!el.matches?.('.bpx-player-dialog-wrap, .bpx-player-popup, .bili-dialog, [class*="dialog"], [class*="modal"], [class*="popup"], [class*="login"]');
  };

  const isViewportLoginLayer = (el) => {
    if (!el || el.nodeType !== 1 || isInHeader(el)) return false;
    // 顶栏登录按钮本身不隐藏；客户端试用模式下保留播放器「试看30秒」按钮
    if (el.closest?.('.header-login-entry, .header-avatar-wrap, .right-entry')) return false;
    if (!options.enableProtocolUnlock && (el.matches?.('.bpx-player-toast-confirm-login') || el.querySelector?.('.bpx-player-toast-confirm-login'))) return false;
    if (el.matches?.(LOGIN_MASK_SELECTOR) || el.matches?.(LOGIN_POPUP_SELECTOR) || isLoginPromptDialog(el)) return true;

    const cls = typeof el.className === 'string' ? el.className : '';
    const looksLogin = /mini-login|login-panel|login-mask|passport-login|bili-login/i.test(cls);
    if (!looksLogin && !el.matches?.(PLAYER_LOGIN_SELECTOR)) return false;

    const style = unsafeWindow.getComputedStyle?.(el) || getComputedStyle(el);
    const rect = el.getBoundingClientRect?.();
    const isLayerPosition = ['fixed', 'absolute', 'sticky'].includes(style.position) || el.parentElement === document.body;
    const isLargeLayer = rect && rect.width >= Math.min(280, unsafeWindow.innerWidth * 0.3) && rect.height >= Math.min(160, unsafeWindow.innerHeight * 0.18);
    const hasLoginForm = !!el.querySelector?.('input[type="password"], input[placeholder*="密码"], input[placeholder*="登录"], button, [class*="login"]');
    return isLayerPosition && (isLargeLayer || hasLoginForm || looksLogin);
  };

  const hideLoginLayersInNode = (node) => {
    if (!node || node.nodeType !== 1) return;
    if (isViewportLoginLayer(node)) hideElement(node);
    node.querySelectorAll?.(`${LOGIN_MASK_SELECTOR},${LOGIN_POPUP_SELECTOR},${PLAYER_LOGIN_SELECTOR}`)?.forEach((el) => {
      if (isInHeader(el)) return;
      if (el.closest?.('.header-login-entry, .header-avatar-wrap, .right-entry')) return;
      if (!options.enableProtocolUnlock && el.matches?.('.bpx-player-toast-confirm-login')) return;
      hideElement(el);
    });
    // 类名模糊匹配与播放 1 分钟“登录可完整播放”弹窗兜底
    node.querySelectorAll?.('[class*="mini-login"], [class*="login-mask"], [class*="login-panel"], [class*="passport-login"], .bpx-player-dialog-wrap, .bpx-player-popup')?.forEach((el) => {
      if (isInHeader(el)) return;
      if (el.closest?.('.header-login-entry, .header-avatar-wrap, .right-entry')) return;
      if (isViewportLoginLayer(el) || /mask|panel|pop|modal|dialog/i.test(el.className || '')) {
        if (/bpx-player-(dialog-wrap|popup)/.test(el.className || '') && !isLoginPromptDialog(el)) return;
        hideElement(el);
      }
    });
  };

  if (document.documentElement) hideLoginLayersInNode(document.documentElement);

  const startLoginLayerGuard = () => {
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        mutation.addedNodes.forEach((node) => hideLoginLayersInNode(node));
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  };

  if (document.body) {
    startLoginLayerGuard();
  } else {
    document.addEventListener('DOMContentLoaded', startLoginLayerGuard, { once: true });
  }

  (function blockLoginAndAutoPause() {
    if (!isPlaybackPage()) return;

    let lastTrustedActionTime = 0;
    let allowInternalPause = false;
    let currentMedia = null;
    let isUserPaused = false;
    let hasPlaybackStarted = false;
    let hasMediaEnded = false;
    const patchedPlayers = new WeakSet();

    const markTrustedAction = (event) => {
      if (event && event.isTrusted === false) return;
      lastTrustedActionTime = Date.now();
    };

    const canPauseNow = () => {
      return allowInternalPause || Date.now() - lastTrustedActionTime <= CONFIG.CLICK_TIMEOUT;
    };

    const isAtMediaEnd = (media) => {
      if (!media) return false;
      if (media.ended) return true;
      return Number.isFinite(media.duration)
        && media.duration > 0
        && media.currentTime >= media.duration - 0.5;
    };

    document.addEventListener('pointerdown', markTrustedAction, { passive: true, capture: true });
    document.addEventListener('keydown', (e) => {
      if (!e.isTrusted) return;
      if (e.code === 'Space' || e.code === 'KeyK' || e.key === ' ' || e.key === 'k' || e.key === 'K') {
        markTrustedAction(e);
      }
    }, { passive: true, capture: true });

    // 自动 play() 常触发浏览器自动播放静音策略；记录用户音量意图并恢复
    let userWantsMuted = false;
    let lastGoodVolume = 0.8;

    const rememberVolumeFrom = (media) => {
      try {
        if (!media) return;
        if (!media.muted && media.volume > 0) {
          lastGoodVolume = media.volume;
          userWantsMuted = false;
        }
      } catch (e) {}
    };

    const restoreUnmute = (media, reason = 'auto') => {
      if (!media || userWantsMuted) return false;
      try {
        if (media.muted || media.volume === 0) {
          media.muted = false;
          if (media.volume === 0) media.volume = lastGoodVolume || 0.8;
          console.log('[Bilibili脚本] 恢复非静音播放:', reason, 'volume=', media.volume);
          return true;
        }
      } catch (e) {}
      return false;
    };

    const safePlay = (media, reason = 'resume') => {
      if (!media || hasMediaEnded || isAtMediaEnd(media)) return Promise.resolve();
      return Promise.resolve(media.play()).then(() => {
        restoreUnmute(media, reason);
      }).catch(() => {});
    };

    document.addEventListener('volumechange', (e) => {
      const m = e.target;
      if (!m || m.tagName !== 'VIDEO' && m.tagName !== 'AUDIO') return;
      try {
        if (m.muted || m.volume === 0) {
          if (Date.now() - lastTrustedActionTime <= CONFIG.CLICK_TIMEOUT) {
            userWantsMuted = true;
          }
        } else {
          userWantsMuted = false;
          lastGoodVolume = m.volume > 0 ? m.volume : lastGoodVolume;
        }
      } catch (err) {}
    }, true);

    // 用户首次点击/按键后强制取消脚本触发的静音
    const unmuteOnGesture = () => {
      try {
        const media = currentMedia || unsafeWindow.player?.mediaElement?.();
        restoreUnmute(media, 'user-gesture');
        document.querySelectorAll('video').forEach((v) => restoreUnmute(v, 'user-gesture-all'));
      } catch (e) {}
    };
    document.addEventListener('pointerdown', unmuteOnGesture, { capture: true, passive: true });
    document.addEventListener('keydown', unmuteOnGesture, { capture: true, passive: true });

    // 原型级受控拦截：仅保护当前守护的 currentMedia，防止播放器 60 秒时绕过实例 media.pause 直接调用原型 pause 卡停视频
    try {
      const mediaProto = (unsafeWindow.HTMLMediaElement || HTMLMediaElement).prototype;
      if (mediaProto && typeof mediaProto.pause === 'function' && !mediaProto.__bfqPauseProtoPatched) {
        mediaProto.__bfqPauseProtoPatched = true;
        const originProtoPause = mediaProto.pause;
        mediaProto.pause = function () {
          if (this === currentMedia && hasPlaybackStarted && !isAtMediaEnd(this) && !canPauseNow()) {
            return;
          }
          return originProtoPause.apply(this, arguments);
        };
      }
    } catch (e) {}

    const bindMediaGuard = (media) => {
      if (!media || media.dataset.bfqPauseGuardBound) return;
      const originMediaPause = media.pause.bind(media);
      rememberVolumeFrom(media);

      media.pause = function () {
        if (!hasPlaybackStarted) return originMediaPause();
        if (isAtMediaEnd(media)) return originMediaPause();
        if (!canPauseNow()) return;
        return originMediaPause();
      };

      media.addEventListener('pause', () => {
        if (media !== currentMedia || !media.isConnected) return;
        if (!hasPlaybackStarted) return;
        if (allowInternalPause) return;
        if (hasMediaEnded || isAtMediaEnd(media)) {
          hasMediaEnded = true;
          return;
        }

        if (Date.now() - lastTrustedActionTime <= CONFIG.CLICK_TIMEOUT) {
          isUserPaused = true;
          return;
        }

        isUserPaused = false;
        safePlay(media, 'anti-pause');
      }, true);

      media.addEventListener('play', () => {
        if (media !== currentMedia || !media.isConnected) return;
        hasMediaEnded = false;
        hasPlaybackStarted = true;
        isUserPaused = false;
        restoreUnmute(media, 'play-event');
      }, true);

      media.addEventListener('playing', () => {
        if (media !== currentMedia || !media.isConnected) return;
        restoreUnmute(media, 'playing-event');
      }, true);

      media.addEventListener('ended', () => {
        if (media !== currentMedia || !media.isConnected) return;
        hasMediaEnded = true;
        isUserPaused = false;
      }, true);

      media.addEventListener('loadedmetadata', () => {
        hasMediaEnded = false;
        rememberVolumeFrom(media);
        setTimeout(() => restoreUnmute(media, 'loadedmetadata'), 50);
        setTimeout(() => restoreUnmute(media, 'loadedmetadata-delay'), 500);
      }, true);

      media.dataset.bfqPauseGuardBound = '1';
    };

    // 持续接管初始及 SPA 重建的 player 实例，避免 15 秒超时或切视频后丢失 getMediaInfo 屏蔽（1 分钟登录弹窗）
    const patchPlayerInstance = (player) => {
      if (!player || typeof player !== 'object' || patchedPlayers.has(player)) return;
      patchedPlayers.add(player);

      if (typeof player.getMediaInfo === 'function') {
        const originGet = player.getMediaInfo;
        player.getMediaInfo = function () {
          const info = originGet.call(this);
          if (!info || typeof info !== 'object') return info;
          return { ...info, absolutePlayTime: 0 };
        };
      }

      if (typeof player.pause === 'function') {
        const originPause = player.pause.bind(player);
        player.pause = function () {
          if (currentMedia && !hasPlaybackStarted) return originPause(...arguments);
          if (isAtMediaEnd(currentMedia)) return originPause(...arguments);
          if (!canPauseNow()) return;
          return originPause(...arguments);
        };
      }

      try {
        const bootMedia = player.mediaElement?.();
        if (bootMedia && typeof bootMedia.volume === 'number' && bootMedia.volume > 0) {
          lastGoodVolume = bootMedia.volume;
        }
        if (bootMedia) userWantsMuted = !!bootMedia.muted && bootMedia.volume === 0;
      } catch (e) {}

      if (typeof player.mediaElement === 'function') {
        const originMediaElementGetter = player.mediaElement.bind(player);
        player.mediaElement = function () {
          const media = originMediaElementGetter();
          bindMediaGuard(media);
          if (media && media !== currentMedia) {
            currentMedia = media;
            hasMediaEnded = !!media.ended;
            hasPlaybackStarted = !media.paused && !media.ended;
            isUserPaused = false;
          } else {
            currentMedia = media || currentMedia;
          }
          return media;
        };
      }
    };

    const trackCurrentMedia = () => {
      try {
        const player = unsafeWindow.player;
        if (player) patchPlayerInstance(player);
        const media = player?.mediaElement?.() || document.querySelector('.bpx-player-container video');
        if (media && media !== currentMedia) {
          currentMedia = media;
          hasMediaEnded = !!media.ended;
          hasPlaybackStarted = !media.paused && !media.ended;
          isUserPaused = false;
          bindMediaGuard(media);
        }
      } catch (e) {}
    };

    trackCurrentMedia();
    setInterval(trackCurrentMedia, 500);

    setInterval(() => {
      const media = currentMedia;
      if (!media || !hasPlaybackStarted || hasMediaEnded || media.ended || document.hidden || allowInternalPause || isUserPaused) return;
      if (media.paused) {
        safePlay(media, 'auto-resume');
      } else if (media.muted && !userWantsMuted) {
        restoreUnmute(media, 'auto-resume-unmute');
      }
    }, CONFIG.AUTO_RESUME_INTERVAL);

    unsafeWindow.__BFQ_ALLOW_INTERNAL_PAUSE__ = () => {
      allowInternalPause = true;
      setTimeout(() => {
        allowInternalPause = false;
      }, CONFIG.CLICK_TIMEOUT);
    };
  })();

  /* ========== 客户端兜底（关闭协议级解锁时启用）========== */
  const installClientArchFallback = () => {
    const patchTrialFlags = (objectCtor) => {
      const originDef = objectCtor?.defineProperty;
      if (typeof originDef !== 'function' || originDef.__bfqTrialFlagsPatched) return;
      const patched = function (obj, prop, desc) {
        if (obj && typeof obj === 'object'
          && obj !== globalThis && obj !== unsafeWindow && obj !== window && !(obj instanceof Element)) {
          if (prop === 'isViewToday') {
            desc = { get: () => true, enumerable: !!desc?.enumerable, configurable: true };
          } else if (prop === 'isVideoAble') {
            desc = {
              get() {
                try {
                  const hq = this?.highestQuality?.quality;
                  if (Number.isFinite(hq) && hq > 0 && hq <= 32) return false;
                } catch (e) {}
                return true;
              },
              enumerable: !!desc?.enumerable,
              configurable: true
            };
          } else if (prop === 'enableUnloginPlaybackRateLimit') {
            desc = { get: () => false, enumerable: !!desc?.enumerable, configurable: true };
          } else if (prop === 'bilingualStatus') {
            desc = {
              get() {
                try {
                  if (this?.subtitleStore?.isAssMode) return 6;
                  const st = this?.subtitleStore?.state;
                  const list = st?.languageList;
                  const bi = st?.bilingual;
                  return list && list.length ? (list.length > 1 ? (bi ? 4 : 3) : 2) : 0;
                } catch (e) { return 0; }
              },
              enumerable: !!desc?.enumerable,
              configurable: true
            };
          } else if (prop === 'translationStatus') {
            desc = {
              get() {
                try {
                  const list = this?.translationStore?.state?.langList;
                  return list && list.length >= 1 ? 1 : null;
                } catch (e) { return null; }
              },
              enumerable: !!desc?.enumerable,
              configurable: true
            };
          } else if (prop === 'endTrial') {
            const rawFn = String(desc?.value || desc?.get || '');
            const hasOwn = (k) => Object.prototype.hasOwnProperty.call(obj, k);
            const isPlayerTrialProto = hasOwn('startTrialHq') || hasOwn('isViewToday') || hasOwn('isVideoAble')
              || /isTrialQuality|thirtyseconds_end|hdPreviewEnded|hasTrialed/.test(rawFn);
            if (isPlayerTrialProto) {
              const noopEndTrial = function () {};
              desc = { value: noopEndTrial, writable: true, enumerable: !!desc?.enumerable, configurable: true };
            }
          }
        }
        return originDef.call(this, obj, prop, desc);
      };
      originDef(patched, '__bfqTrialFlagsPatched', { value: true });
      objectCtor.defineProperty = patched;
    };
    patchTrialFlags(Object);
    if (unsafeWindow.Object && unsafeWindow.Object !== Object) patchTrialFlags(unsafeWindow.Object);

    // 精准延长播放器 30 秒试用结束倒计时（仅匹配 endTrial 或点击试用按钮后 3 秒内的 30000ms 定时器，不干扰心跳与进度上报）
    let lastTrialClickAt = 0;
    let hasEnteredTrial = false;
    const isTrialEndTimeout = (fn, delayNum) => {
      if (delayNum !== 30000) return false;
      const fnName = typeof fn === 'function' ? String(fn.name || '') : '';
      if (fnName === 'endTrial' || fnName === 'bound endTrial') return true;
      const fnText = typeof fn === 'function' ? String(fn) : String(fn || '');
      if (/isTrialQuality|thirtyseconds_end|hdPreviewEnded|高清试看已结束|hasTrialed/.test(fnText)) return true;
      return lastTrialClickAt > 0 && Date.now() - lastTrialClickAt <= 3000;
    };

    try {
      const originSetTimeout = unsafeWindow.setTimeout;
      if (typeof originSetTimeout === 'function' && !originSetTimeout.__bfqTrialTimerPatched) {
        const wrappedSetTimeout = function (fn, delay, ...rest) {
          const delayNum = Number(delay);
          if (isTrialEndTimeout(fn, delayNum)) {
            delay = CONFIG.TRIAL_TIMEOUT;
          }
          return originSetTimeout.call(this, fn, delay, ...rest);
        };
        wrappedSetTimeout.__bfqTrialTimerPatched = true;
        unsafeWindow.setTimeout = wrappedSetTimeout;
      }
    } catch (e) {}

    // 监听用户手动点击「试看30秒」，同步记录时间窗口以保障无限试用
    document.addEventListener('click', (e) => {
      if (e.target?.closest?.('.bpx-player-toast-confirm-login')) {
        lastTrialClickAt = Date.now();
        hasEnteredTrial = true;
      }
    }, true);

    // 试用按钮自动点击与画质掉档恢复解耦：不再因画质状态 unknown 或 requestQuality 冷却错过「试看30秒」按钮
    let lastQualityActionAt = 0;
    let pendingTrialClick = false;
    const clickedTrialButtons = new WeakSet();
    const canClickTrialButton = () => {
      return isPlaybackPage() && !document.hidden && !isBilibiliLoggedIn()
        && getKnownQualityState() !== 'high';
    };
    const canActOnQuality = () => {
      return isPlaybackPage() && !document.hidden && !isBilibiliLoggedIn()
        && canForceTrialQuality(true, getKnownQualityState(), lastQualityActionAt);
    };

    const requestTargetQuality = (reason = 'manual') => {
      if (!hasEnteredTrial || !canActOnQuality()) return false;
      const target = getEffectiveTargetQn();
      try {
        const player = unsafeWindow.player;
        const supported = getSupportedQualityValues(player);
        if (typeof player?.requestQuality === 'function' && (!supported.length || supported.includes(target))) {
          lastQualityActionAt = Date.now();
          pauseWhileSwitchingQuality(target);
          Promise.resolve(player.requestQuality(target)).catch((err) => {
            if (!String(err?.message || err).includes('Same as current quality')) {
              console.warn('[Bilibili脚本] 画质切换失败:', err, '来源:', reason);
            }
          });
          return true;
        }
      } catch (err) {
        console.warn('[Bilibili脚本] 画质切换失败:', err, '来源:', reason);
      }
      return false;
    };

    // 同时处理首次加载、试用到期掉档和 SPA 切换后重建的播放器。
    const observeTrialButton = () => {
      const checkTrialButton = () => {
        const btn = document.querySelector('.bpx-player-toast-confirm-login');
        if (btn && !clickedTrialButtons.has(btn)) {
          if (pendingTrialClick || !canClickTrialButton()) return;
          pendingTrialClick = true;

          setTimeout(() => {
            pendingTrialClick = false;
            if (!btn.isConnected || clickedTrialButtons.has(btn) || !canClickTrialButton()) return;
            lastTrialClickAt = Date.now();
            lastQualityActionAt = Date.now();
            hasEnteredTrial = true;
            try { btn.click(); clickedTrialButtons.add(btn); } catch (e) { return; }

            if (options.isWaitUntilHighQualityLoaded && unsafeWindow.player?.mediaElement) {
              const media = unsafeWindow.player.mediaElement();
              const wasPlaying = !media.paused;
              if (wasPlaying) {
                unsafeWindow.__BFQ_ALLOW_INTERNAL_PAUSE__?.();
                media.pause();
              }
              let resumed = false;
              const resumeAfterSwitch = () => {
                if (resumed) return;
                resumed = true;
                clearInterval(checkToast);
                if (wasPlaying && media.isConnected && !media.ended && media.paused) {
                  Promise.resolve(media.play()).catch(() => {});
                }
              };
              const checkToast = setInterval(() => {
                const toastTexts = document.querySelectorAll('.bpx-player-toast-text');
                if ([...toastTexts].some(el => el.textContent.endsWith('试用中')) || getKnownQualityState() === 'high') {
                  resumeAfterSwitch();
                }
              }, CONFIG.TOAST_CHECK_INTERVAL);
              setTimeout(resumeAfterSwitch, 10000);
            }
          }, CONFIG.BUTTON_CLICK_DELAY);
          return;
        }
        requestTargetQuality('trial-drop-watch');
      };

      const observer = new MutationObserver(checkTrialButton);
      observer.observe(document.body, { childList: true, subtree: true });
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) checkTrialButton();
      });
      checkTrialButton();
      setInterval(checkTrialButton, 1500);
    };

    if (document.body) observeTrialButton();
    else document.addEventListener('DOMContentLoaded', observeTrialButton);
  };

  if (!options.enableProtocolUnlock) {
    installClientArchFallback();
  }


  /* 倍速控制模块（参考 polywock/globalSpeed 的 GhostMode：原型级 playbackRate setter 拦截 + 校验回写，强制绕过站点自定义 setter）
     MIT License, Copyright (c) polywock — 仅借鉴核心兼容机制，缩窄到 B 站 media 元素 */
  function installPlaybackRateController() {
    if (unsafeWindow.__bfqRateControllerInstalled) return;
    unsafeWindow.__bfqRateControllerInstalled = true;
    const isVideoPage = isPlaybackPage();
    const isLivePage = PAGE_RE.live.test(location.href);

    const proto = (unsafeWindow.HTMLMediaElement || HTMLMediaElement).prototype;
    const ogDesc = Object.getOwnPropertyDescriptor(proto, 'playbackRate');
    if (!ogDesc || !ogDesc.get || !ogDesc.set) return;
    if (proto.__bfqRatePatched) return; // 与 globalSpeed 等共存：已 hook 过就不重复
    proto.__bfqRatePatched = true;

    const clipsTargetRate = new WeakMap();
    const OFFICIAL_PRESET_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];
    let lastOfficialSpeedClickAt = 0;
    let syncingOfficialRate = false;
    const isBiliMedia = (el) => {
      try { return el instanceof HTMLMediaElement; } catch (e) { return false; }
    };

    const applyRate = (el, rate) => {
      if (!el || !isBiliMedia(el)) return false;
      try {
        ogDesc.set.call(el, rate);
        if (Math.abs(ogDesc.get.call(el) - rate) > 0.001) ogDesc.set.call(el, rate);
        clipsTargetRate.set(el, rate);
        return Math.abs(ogDesc.get.call(el) - rate) < 0.001;
      } catch (e) { return false; }
    };

    // 原型级覆盖 setter：站点后续 set 都会被记录并校正回来；用户刚点击官方倍速时同步给脚本而非覆盖
    Object.defineProperty(proto, 'playbackRate', {
      configurable: true,
      enumerable: true,
      get() { return ogDesc.get.call(this); },
      set(v) {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) return ogDesc.set.call(this, v);
        if (!holdRateActive && !syncingOfficialRate && Date.now() - lastOfficialSpeedClickAt <= 1200) {
          options.playbackRate = Math.max(0.07, Math.min(16, n));
          GM_setValue('playbackRate', options.playbackRate);
          refreshBtnLabel();
          refreshPop();
          if (options.enablePlaybackRateControl && options.playbackRate !== 1) startEnforce(); else stopEnforce();
        }
        clipsTargetRate.set(this, n);
        const target = holdRateActive && this === holdRateMedia ? options.holdPlaybackRate : n;
        ogDesc.set.call(this, target);
        if (Math.abs(ogDesc.get.call(this) - target) > 0.001) ogDesc.set.call(this, target);
      },
    });

    const applyToAllMedia = (forceApplyOne = false) => {
      if (!options.enablePlaybackRateControl && !holdRateActive) return;
      document.querySelectorAll('video, audio').forEach(m => {
        if (!isBiliMedia(m)) return;
        const target = holdRateActive && m === holdRateMedia ? options.holdPlaybackRate : options.playbackRate;
        if (target === 1 && !forceApplyOne) return;
        const cur = ogDesc.get.call(m);
        if (Math.abs(cur - target) > 0.001) applyRate(m, target);
        else if (target === 1 && forceApplyOne) clipsTargetRate.set(m, 1);
      });
    };

    let enforceTimer = null;
    const mediaObserver = new MutationObserver(() => applyToAllMedia());
    const startEnforce = () => {
      if (enforceTimer) return;
      enforceTimer = setInterval(applyToAllMedia, 1500);
      if (isVideoPage || isLivePage) {
        try { mediaObserver.observe(document.body, { childList: true, subtree: true }); } catch (e) {}
      }
    };
    const stopEnforce = () => {
      if (enforceTimer) { clearInterval(enforceTimer); enforceTimer = null; }
      mediaObserver.disconnect();
    };
    if (options.enablePlaybackRateControl && options.playbackRate !== 1) startEnforce();

    document.addEventListener('ratechange', (e) => {
      const m = e.target;
      if ((!options.enablePlaybackRateControl && !(holdRateActive && m === holdRateMedia)) || !isBiliMedia(m)) return;
      const target = holdRateActive && m === holdRateMedia
        ? options.holdPlaybackRate
        : (clipsTargetRate.get(m) || options.playbackRate);
      if (!target || target === 1) return;
      const cur = ogDesc.get.call(m);
      if (Math.abs(cur - target) > 0.001) ogDesc.set.call(m, target);
    }, true);

    /* ===== 倍速按钮（播放器原生右侧控制栏） ===== */
    addStyle(`
#bfq-speed-control{position:relative;display:inline-flex;align-items:center;justify-content:center;width:auto!important;min-width:48px;height:22px;line-height:22px;margin:0 6px 0 0;padding:0;flex:0 0 auto;vertical-align:middle}
#bfq-speed-btn{display:inline-flex;align-items:center;justify-content:center;gap:3px;padding:0 6px;height:22px;line-height:22px;color:#fff;cursor:pointer;font-size:13px;border-radius:11px;user-select:none;white-space:nowrap;opacity:.92;transition:opacity .2s,background .2s}
#bfq-speed-btn:hover{opacity:1;background:rgba(255,255,255,.14)}
:fullscreen #bfq-speed-control,:-webkit-full-screen #bfq-speed-control{display:none!important}
#bfq-speed-btn .bfq-speed-label{font-weight:600;letter-spacing:.3px}
#bfq-speed-btn .bfq-speed-chev{font-size:10px;opacity:.75;margin-left:1px}
.bfq-speed-pop{position:absolute;bottom:calc(100% + 10px);right:0;z-index:1001;width:248px;padding:12px;box-sizing:border-box;background:#fff;color:#18191c;text-align:left;line-height:1.4;font-weight:400;text-shadow:none;border:1px solid #edf1f7;border-radius:16px;box-shadow:0 12px 32px rgba(24,25,28,.18),0 2px 8px rgba(0,174,236,.08);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Segoe UI",sans-serif;display:none}
.bfq-speed-pop.show{display:block;animation:bfqPopIn .18s cubic-bezier(.22,1,.36,1)}
@keyframes bfqPopIn{from{opacity:0;transform:translateY(6px) scale(.97)}to{opacity:1;transform:translateY(0) scale(1)}}
.bfq-speed-pop .bfq-pop-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;padding:0 2px}
.bfq-speed-pop .bfq-pop-title{font-size:13px;font-weight:700;color:#18191c;display:flex;align-items:center;gap:5px}
.bfq-speed-pop .bfq-pop-badge{font-size:11px;font-weight:700;color:#fb7299;background:#fff0f5;padding:2px 8px;border-radius:999px}
.bfq-speed-pop .bfq-preset-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin-bottom:8px}
.bfq-speed-pop .bfq-row{padding:6px 0;font-size:12.5px;font-weight:600;color:#3d4450;background:#f5f7fa;border:1px solid transparent;border-radius:10px;cursor:pointer;display:flex;justify-content:center;align-items:center;transition:all .16s ease}
.bfq-speed-pop .bfq-row:hover{background:#eaf7fe;color:#00aeec;border-color:#bfeafb}
.bfq-speed-pop .bfq-row.active{color:#fff;background:linear-gradient(135deg,#00aeec,#26c6ff);border-color:transparent;box-shadow:0 3px 10px rgba(0,174,236,.28)}
.bfq-speed-pop .bfq-row.bfq-row-custom{width:100%;justify-content:space-between;padding:6px 10px;margin-bottom:8px;box-sizing:border-box;font-size:12px}
.bfq-speed-pop .bfq-row.bfq-row-custom.active::after{content:'✓';font-weight:700}
.bfq-speed-pop .bfq-card{background:#f7f9fc;border:1px solid #edf1f7;border-radius:12px;padding:8px 10px;margin-bottom:8px}
.bfq-speed-pop .bfq-custom-label{font-size:11.5px;line-height:1.4;color:#61666d;margin-bottom:6px;text-align:left;font-weight:500}
.bfq-speed-pop .bfq-custom-row{display:flex;align-items:center;gap:6px}
.bfq-speed-pop .bfq-custom-row input{flex:1;min-width:0;width:64px;height:28px;line-height:20px;padding:4px 8px;box-sizing:border-box;border:1px solid #dce2ec;border-radius:8px;font-size:13px;font-weight:600;color:#18191c!important;background:#fff!important;-webkit-text-fill-color:#18191c!important;caret-color:#18191c!important;text-align:left;outline:none;transition:border-color .16s,box-shadow .16s}
.bfq-speed-pop .bfq-custom-row input:focus{border-color:#00aeec;box-shadow:0 0 0 3px rgba(0,174,236,.14)}
.bfq-speed-pop .bfq-custom-row button{flex-shrink:0;height:28px;line-height:20px;padding:0 11px;background:linear-gradient(135deg,#00aeec,#23c4ff);color:#fff!important;border:none;border-radius:8px;cursor:pointer;font-size:12px;font-weight:600;white-space:nowrap;transition:transform .14s,box-shadow .14s}
.bfq-speed-pop .bfq-custom-row button:hover{transform:translateY(-1px);box-shadow:0 3px 8px rgba(0,174,236,.3)}
.bfq-speed-pop .bfq-toggle{padding:8px 10px;font-size:12.5px;font-weight:500;color:#3d4450;background:#f7f9fc;border:1px solid #edf1f7;border-radius:12px;display:flex;justify-content:space-between;align-items:center;cursor:pointer;transition:background .16s}
.bfq-speed-pop .bfq-toggle:hover{background:#eef6fb}
.bfq-speed-pop .bfq-toggle .bfq-mini-switch{width:36px;height:20px;background:#d2d8e2;border-radius:999px;position:relative;transition:background .22s}
.bfq-speed-pop .bfq-toggle .bfq-mini-switch.on{background:linear-gradient(135deg,#00aeec,#23c4ff)}
.bfq-speed-pop .bfq-toggle .bfq-mini-switch::after{content:'';position:absolute;top:2px;left:2px;width:16px;height:16px;background:#fff;border-radius:50%;box-shadow:0 1px 3px rgba(0,0,0,.18);transition:left .22s cubic-bezier(.34,1.56,.64,1)}
.bfq-speed-pop .bfq-toggle .bfq-mini-switch.on::after{left:18px}
.bfq-seek-layer{position:absolute;inset:0;z-index:20;pointer-events:none;display:flex;align-items:center;justify-content:space-between;padding:0 18%;opacity:0;visibility:hidden;transition:opacity .18s,visibility .18s}
.bfq-seek-layer.show{opacity:1;visibility:visible}
.bfq-seek-btn{pointer-events:auto;width:58px;height:58px;border:1px solid rgba(255,255,255,.22);border-radius:50%;background:rgba(24,25,28,.56);backdrop-filter:blur(6px);color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1px;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.28);font-family:sans-serif;transition:transform .16s cubic-bezier(.34,1.56,.64,1),background .16s}
.bfq-seek-btn:hover{background:rgba(0,174,236,.82);transform:scale(1.08)}
.bfq-seek-btn .bfq-seek-icon{font-size:22px;line-height:20px}
.bfq-seek-btn .bfq-seek-time{font-size:11px;font-weight:700;line-height:14px}
.bfq-hold-rate-indicator{position:absolute;left:50%;top:14%;z-index:22;transform:translate(-50%,-8px);padding:7px 16px;border-radius:999px;background:rgba(24,25,28,.72);backdrop-filter:blur(6px);border:1px solid rgba(255,255,255,.16);color:#fff;font:600 13px/1.2 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;pointer-events:none;opacity:0;visibility:hidden;transition:opacity .18s,transform .18s,visibility .18s}
.bfq-hold-rate-indicator.show{opacity:1;visibility:visible;transform:translate(-50%,0)}
.bfq-seek-btn[data-seek-action="forward"]{-webkit-touch-callout:none;touch-action:none}
    `);

    const SPEED_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3];
    const fmtRate = (n) => {
      const r = Number(n);
      if (Number.isInteger(r)) return `${r}x`;
      return `${r.toFixed(2).replace(/0$/, '')}x`;
    };

    const getPlayerUi = () => {
      const player = document.querySelector('.bpx-player-container') ||
        document.querySelector('.bilibili-player-video-wrap')?.closest('.bilibili-player');
      if (!player) return null;
      const controls = player.querySelector('.bpx-player-control-bottom-right') ||
        player.querySelector('.bilibili-player-video-control-bottom-right');
      const video = player.querySelector('video');
      const videoWrap = player.querySelector('.bpx-player-video-wrap') ||
        player.querySelector('.bilibili-player-video-wrap') || player;
      return { player, controls, video, videoWrap };
    };

    const isPlayerUiReady = (ui) => {
      if (!ui?.controls || !ui.video || document.hidden) return false;
      const rect = ui.controls.getBoundingClientRect();
      return ui.controls.isConnected && ui.video.isConnected &&
        ui.video.readyState >= HTMLMediaElement.HAVE_METADATA &&
        rect.width > 0 && rect.height > 0;
    };

    let controlEl = null;
    let btnEl = null;
    let popEl = null;
    let seekLayerEl = null;
    let seekHideTimer = null;
    let holdIndicatorEl = null;
    let holdTimer = null;
    let holdPointerId = null;
    let holdStartX = 0;
    let holdStartY = 0;
    let holdRateActive = false;
    let holdRateMedia = null;
    let holdRestoreRate = 1;
    let holdPointerHost = null;
    let suppressNextForwardClick = false;
    const boundSeekHosts = new WeakSet();

    const syncFullscreenUi = () => {
      const isFullscreen = !!(document.fullscreenElement || document.webkitFullscreenElement);
      if (controlEl) controlEl.style.display = isFullscreen ? 'none' : '';
      if (isFullscreen && popEl) popEl.classList.remove('show');
    };

    document.addEventListener('fullscreenchange', syncFullscreenUi);
    document.addEventListener('webkitfullscreenchange', syncFullscreenUi);

    const refreshBtnLabel = () => {
      if (btnEl) btnEl.querySelector('.bfq-speed-label').textContent = `▶ ${fmtRate(options.playbackRate)}`;
    };

    const refreshPop = () => {
      if (!popEl) return;
      const customActive = SPEED_PRESETS.every(s => Math.abs(s - options.playbackRate) >= 0.001);
      const presetRows = SPEED_PRESETS.map(s => {
        const active = Math.abs(s - options.playbackRate) < 0.001 ? 'active' : '';
        return `<div class="bfq-row ${active}" data-rate="${s}">${fmtRate(s)}</div>`;
      }).join('');
      popEl.innerHTML = `
        <div class="bfq-pop-head">
          <span class="bfq-pop-title">⚡ 播放控制</span>
          <span class="bfq-pop-badge">${fmtRate(options.playbackRate)}</span>
        </div>
        <div class="bfq-preset-grid">${presetRows}</div>
        <div class="bfq-row bfq-row-custom ${customActive ? 'active' : ''}" data-rate="custom"><span>自定义倍速</span><span>${fmtRate(options.customPlaybackRate)}</span></div>
        <div class="bfq-card bfq-custom">
          <div class="bfq-custom-label">自定义倍速 (0.07 - 16x)</div>
          <div class="bfq-custom-row">
            <input type="number" min="0.07" max="16" step="0.05" value="${options.customPlaybackRate}" />
            <button data-action="apply-rate">应用</button>
          </div>
        </div>
        <div class="bfq-card bfq-custom bfq-seek-config">
          <div class="bfq-custom-label">后退 / 前进秒数 (1 - 300s)</div>
          <div class="bfq-custom-row">
            <input data-seek="backward" type="number" min="1" max="300" step="1" value="${options.seekBackwardSeconds}" title="后退秒数" />
            <input data-seek="forward" type="number" min="1" max="300" step="1" value="${options.seekForwardSeconds}" title="前进秒数" />
            <button data-action="apply-seek">应用</button>
          </div>
        </div>
        <div class="bfq-card bfq-custom bfq-hold-rate-config">
          <div class="bfq-custom-label">长按前进 2s 临时加速 (1 - 16x)</div>
          <div class="bfq-custom-row">
            <input data-hold-rate type="number" min="1" max="16" step="0.25" value="${options.holdPlaybackRate}" title="临时倍速" />
            <button data-action="apply-hold-rate">应用</button>
          </div>
        </div>
        <div class="bfq-toggle" data-toggle="enable">
          <span>启用倍速锁定</span>
          <span class="bfq-mini-switch ${options.enablePlaybackRateControl ? 'on' : ''}"></span>
        </div>`;
    };

    const syncOfficialSpeedUi = (rate, { uiOnly = false } = {}) => {
      try {
        const r = Number(rate);
        if (!Number.isFinite(r) || r <= 0) return;
        const isOfficialPreset = OFFICIAL_PRESET_RATES.some(p => Math.abs(p - r) < 0.001);
        if (!uiOnly && isOfficialPreset && typeof unsafeWindow.player?.setPlaybackRate === 'function') {
          syncingOfficialRate = true;
          try {
            unsafeWindow.player.setPlaybackRate(r);
          } catch (e) {} finally {
            syncingOfficialRate = false;
          }
        }
        const label = Math.abs(r - 1) < 0.001 ? '倍速' : fmtRate(r);
        document.querySelectorAll('.bpx-player-ctrl-playbackrate-result, .bilibili-player-video-btn-speed-name').forEach(el => {
          el.textContent = label;
        });
        document.querySelectorAll('.bpx-player-ctrl-playbackrate-menu-item').forEach(item => {
          const val = Number(item.dataset?.value || item.getAttribute?.('data-value'));
          if (!Number.isFinite(val)) return;
          item.classList?.toggle('bpx-state-active', Math.abs(val - r) < 0.001);
        });
      } catch (e) {}
    };

    const setRate = (rate, { fromOfficial = false } = {}) => {
      let r = Number(rate);
      if (!Number.isFinite(r)) return;
      r = Math.max(0.07, Math.min(16, r));
      options.playbackRate = r;
      GM_setValue('playbackRate', r);
      if (!fromOfficial) syncOfficialSpeedUi(r, { uiOnly: false });
      applyToAllMedia(true);
      syncOfficialSpeedUi(r, { uiOnly: true });
      refreshBtnLabel();
      refreshPop();
      if (options.enablePlaybackRateControl && r !== 1) startEnforce(); else stopEnforce();
      console.log('[Bilibili脚本] 倍速设置为', r, fromOfficial ? '(来自官方倍速栏)' : '');
    };

    // 监听用户点击 B 站官方倍速菜单，双向同步到脚本状态，不再被脚本定时覆盖
    document.addEventListener('click', (e) => {
      const item = e.target?.closest?.('.bpx-player-ctrl-playbackrate-menu-item, .bilibili-player-video-btn-speed-menu-list');
      if (!item) return;
      const raw = item.dataset?.value || item.getAttribute?.('data-value') || (item.textContent || '').replace(/[^\d.]/g, '');
      const parsed = Number(raw);
      if (!Number.isFinite(parsed) || parsed <= 0) return;
      lastOfficialSpeedClickAt = Date.now();
      setRate(parsed, { fromOfficial: true });
    }, true);

    const onPopClick = (e) => {
      const row = e.target.closest?.('.bfq-row');
      if (row) {
        if (row.dataset.rate === 'custom') setRate(options.customPlaybackRate);
        else setRate(Number(row.dataset.rate));
        return;
      }
      const applyBtn = e.target.closest?.('button');
      if (applyBtn) {
        if (applyBtn.dataset.action === 'apply-rate') {
          const input = applyBtn.closest('.bfq-custom')?.querySelector('input');
          const v = Number(input?.value);
          if (Number.isFinite(v) && v > 0) {
            options.customPlaybackRate = v;
            GM_setValue('customPlaybackRate', v);
            setRate(v);
          }
        } else if (applyBtn.dataset.action === 'apply-seek') {
          const root = applyBtn.closest('.bfq-seek-config');
          const backward = Math.max(1, Math.min(300, Math.round(Number(root?.querySelector('[data-seek="backward"]')?.value) || 10)));
          const forward = Math.max(1, Math.min(300, Math.round(Number(root?.querySelector('[data-seek="forward"]')?.value) || 15)));
          options.seekBackwardSeconds = backward;
          options.seekForwardSeconds = forward;
          GM_setValue('seekBackwardSeconds', backward);
          GM_setValue('seekForwardSeconds', forward);
          refreshPop();
          refreshSeekLabels();
        } else if (applyBtn.dataset.action === 'apply-hold-rate') {
          const value = Number(applyBtn.closest('.bfq-hold-rate-config')?.querySelector('[data-hold-rate]')?.value);
          options.holdPlaybackRate = Math.max(1, Math.min(16, Number.isFinite(value) ? value : 2));
          GM_setValue('holdPlaybackRate', options.holdPlaybackRate);
          refreshPop();
          refreshSeekLabels();
        }
        return;
      }
      const toggle = e.target.closest?.('.bfq-toggle');
      if (toggle) {
        options.enablePlaybackRateControl = !options.enablePlaybackRateControl;
        GM_setValue('enablePlaybackRateControl', options.enablePlaybackRateControl);
        const sw = toggle.querySelector('.bfq-mini-switch');
        if (sw) sw.classList.toggle('on', options.enablePlaybackRateControl);
        if (options.enablePlaybackRateControl) {
          applyToAllMedia();
          if (options.playbackRate !== 1) startEnforce();
        } else {
          stopEnforce();
          document.querySelectorAll('video, audio').forEach(m => applyRate(m, 1));
          syncOfficialSpeedUi(1, { uiOnly: false });
        }
      }
    };

    const buildBtn = () => {
      const btn = document.createElement('div');
      btn.id = 'bfq-speed-btn';
      btn.title = '脚本倍速控制';
      btn.innerHTML = `<span class="bfq-speed-label">▶ ${fmtRate(options.playbackRate)}</span><span class="bfq-speed-chev">▾</span>`;
      return btn;
    };

    const refreshSeekLabels = () => {
      if (!seekLayerEl) return;
      const backward = seekLayerEl.querySelector('[data-seek-action="backward"] .bfq-seek-time');
      const forward = seekLayerEl.querySelector('[data-seek-action="forward"] .bfq-seek-time');
      if (backward) backward.textContent = `${options.seekBackwardSeconds}s`;
      if (forward) forward.textContent = `${options.seekForwardSeconds}s`;
      const backwardButton = seekLayerEl.querySelector('[data-seek-action="backward"]');
      const forwardButton = seekLayerEl.querySelector('[data-seek-action="forward"]');
      if (backwardButton) backwardButton.title = `后退 ${options.seekBackwardSeconds} 秒`;
      if (forwardButton) forwardButton.title = `点击前进 ${options.seekForwardSeconds} 秒，长按临时 ${fmtRate(options.holdPlaybackRate)}`;
    };

    const hideSeekControls = () => {
      if (seekHideTimer) clearTimeout(seekHideTimer);
      seekHideTimer = null;
      seekLayerEl?.classList.remove('show');
    };

    const showSeekControls = () => {
      seekLayerEl?.classList.add('show');
      if (seekHideTimer) clearTimeout(seekHideTimer);
      seekHideTimer = setTimeout(hideSeekControls, 2000);
    };

    const seekVideo = (direction) => {
      const video = getPlayerUi()?.video;
      if (!video || !Number.isFinite(video.currentTime)) return;
      const delta = direction === 'backward' ? -options.seekBackwardSeconds : options.seekForwardSeconds;
      const maxTime = Number.isFinite(video.duration) ? video.duration : video.currentTime + Math.max(delta, 0);
      video.currentTime = Math.max(0, Math.min(maxTime, video.currentTime + delta));
      showSeekControls();
    };

    const clearHoldTimer = () => {
      if (holdTimer) clearTimeout(holdTimer);
      holdTimer = null;
    };

    const releaseHoldPointer = () => {
      if (holdPointerHost && holdPointerId != null) {
        try {
          if (holdPointerHost.hasPointerCapture?.(holdPointerId)) holdPointerHost.releasePointerCapture(holdPointerId);
        } catch (e) {}
      }
      holdPointerId = null;
      holdPointerHost = null;
    };

    const restoreHoldRate = () => {
      clearHoldTimer();
      releaseHoldPointer();
      if (!holdRateActive) return;
      const media = holdRateMedia;
      const restoreRate = holdRestoreRate;
      holdRateActive = false;
      holdRateMedia = null;
      holdIndicatorEl?.classList.remove('show');
      if (media?.isConnected) applyRate(media, restoreRate);
      applyToAllMedia();
    };

    const activateHoldRate = () => {
      const video = getPlayerUi()?.video;
      if (!video || video.paused || !Number.isFinite(video.playbackRate)) {
        releaseHoldPointer();
        return;
      }
      holdRateMedia = video;
      holdRestoreRate = ogDesc.get.call(video) || options.playbackRate || 1;
      holdRateActive = true;
      applyRate(video, options.holdPlaybackRate);
      if (holdIndicatorEl) {
        holdIndicatorEl.textContent = `${fmtRate(options.holdPlaybackRate)} 临时倍速`;
        holdIndicatorEl.classList.add('show');
      }
    };

    const beginHoldRate = (event) => {
      if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
      restoreHoldRate();
      holdPointerId = event.pointerId;
      holdPointerHost = event.currentTarget;
      try { holdPointerHost.setPointerCapture?.(holdPointerId); } catch (e) {}
      holdStartX = event.clientX;
      holdStartY = event.clientY;
      holdTimer = setTimeout(activateHoldRate, 2000);
    };

    const moveHoldRate = (event) => {
      if (event.pointerId !== holdPointerId || holdRateActive) return;
      if (Math.hypot(event.clientX - holdStartX, event.clientY - holdStartY) > 12) {
        clearHoldTimer();
        releaseHoldPointer();
      }
    };

    const endHoldRate = (event) => {
      if (holdPointerId == null || (event?.pointerId != null && event.pointerId !== holdPointerId)) return;
      const wasActive = holdRateActive;
      restoreHoldRate();
      if (wasActive) {
        suppressNextForwardClick = true;
        setTimeout(() => { suppressNextForwardClick = false; }, 500);
      }
    };

    const mountSeekControls = (ui) => {
      if (!ui?.videoWrap) return;
      if (!seekLayerEl?.isConnected || seekLayerEl.parentElement !== ui.videoWrap) {
        seekLayerEl?.remove();
        seekLayerEl = document.createElement('div');
        seekLayerEl.className = 'bfq-seek-layer';
        seekLayerEl.innerHTML = `
          <button class="bfq-seek-btn" data-seek-action="backward" title="后退 ${options.seekBackwardSeconds} 秒">
            <span class="bfq-seek-icon">↶</span><span class="bfq-seek-time">${options.seekBackwardSeconds}s</span>
          </button>
          <button class="bfq-seek-btn" data-seek-action="forward" title="点击前进 ${options.seekForwardSeconds} 秒，长按临时 ${fmtRate(options.holdPlaybackRate)}">
            <span class="bfq-seek-icon">↷</span><span class="bfq-seek-time">${options.seekForwardSeconds}s</span>
          </button>`;
        ui.videoWrap.style.position = ui.videoWrap.style.position || 'relative';
        ui.videoWrap.appendChild(seekLayerEl);
        holdIndicatorEl?.remove();
        holdIndicatorEl = document.createElement('div');
        holdIndicatorEl.className = 'bfq-hold-rate-indicator';
        ui.videoWrap.appendChild(holdIndicatorEl);
        seekLayerEl.querySelectorAll('[data-seek-action]').forEach((button) => {
          button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (button.dataset.seekAction === 'forward' && suppressNextForwardClick) {
              suppressNextForwardClick = false;
              return;
            }
            seekVideo(button.dataset.seekAction);
          });
        });
        const forwardButton = seekLayerEl.querySelector('[data-seek-action="forward"]');
        forwardButton?.addEventListener('pointerdown', beginHoldRate, true);
        forwardButton?.addEventListener('contextmenu', (event) => {
          if (holdPointerId != null || holdRateActive) event.preventDefault();
        }, true);
      }
      if (!boundSeekHosts.has(ui.videoWrap)) {
        boundSeekHosts.add(ui.videoWrap);
        ui.videoWrap.addEventListener('click', (event) => {
          if (event.target.closest?.('.bfq-seek-btn')) return;
          showSeekControls();
        }, true);
      }
      refreshSeekLabels();
    };

    const mount = () => {
      const ui = getPlayerUi();
      if (!ui?.video?.isConnected || !ui?.videoWrap?.isConnected) return;
      mountSeekControls(ui);
      if (!isPlayerUiReady(ui)) return;
      if (controlEl?.isConnected && controlEl.parentElement === ui.controls) return;

      controlEl?.remove();
      controlEl = document.createElement('div');
      controlEl.id = 'bfq-speed-control';
      if (ui.controls.classList?.contains('bpx-player-control-bottom-right')) {
        controlEl.className = 'bpx-player-ctrl-btn bfq-speed-control';
      }
      btnEl = buildBtn();
      popEl = document.createElement('div');
      popEl.className = 'bfq-speed-pop';
      refreshPop();
      controlEl.appendChild(btnEl);
      controlEl.appendChild(popEl);
      ui.controls.prepend(controlEl);
      syncFullscreenUi();
      syncOfficialSpeedUi(options.playbackRate, { uiOnly: true });
      btnEl.addEventListener('click', (e) => {
        e.stopPropagation();
        popEl.classList.toggle('show');
      });
      popEl.addEventListener('click', onPopClick);
      console.log('[Bilibili脚本] 倍速按钮已挂载');
    };

    document.addEventListener('click', (e) => {
      if (popEl && btnEl && !popEl.contains(e.target) && !btnEl.contains(e.target)) popEl.classList.remove('show');
    }, true);

    let mountTimer = null;
    const scheduleMount = () => {
      if (mountTimer) return;
      mountTimer = setTimeout(() => {
        mountTimer = null;
        mount();
        applyToAllMedia();
      }, 120);
    };

    const mountObserver = new MutationObserver((mutations) => {
      const currentControls = getPlayerUi()?.controls;
      const currentVideoWrap = getPlayerUi()?.videoWrap;
      const controlChanged = !controlEl?.isConnected || controlEl.parentElement !== currentControls;
      const seekLayerChanged = !seekLayerEl?.isConnected || seekLayerEl.parentElement !== currentVideoWrap;
      const videoAdded = mutations.some((mutation) => [...mutation.addedNodes].some((node) =>
        node.nodeType === 1 && (node.matches?.('video') || node.querySelector?.('video'))
      ));
      if (controlChanged || seekLayerChanged || videoAdded) scheduleMount();
    });
    const startMountWatch = () => {
      scheduleMount();
      try { mountObserver.observe(document.body, { childList: true, subtree: true }); } catch (e) {}
    };

    document.addEventListener('visibilitychange', scheduleMount);
    document.addEventListener('pointermove', moveHoldRate, true);
    document.addEventListener('pointerup', endHoldRate, true);
    document.addEventListener('pointercancel', endHoldRate, true);
    document.addEventListener('pause', (event) => {
      if (event.target === holdRateMedia) restoreHoldRate();
    }, true);
    unsafeWindow.addEventListener('blur', restoreHoldRate);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) restoreHoldRate();
    });
    document.addEventListener('loadedmetadata', scheduleMount, true);
    unsafeWindow.navigation?.addEventListener?.('navigate', scheduleMount);

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startMountWatch, { once: true });
    } else {
      startMountWatch();
    }
    setTimeout(applyToAllMedia, 800);
    setTimeout(applyToAllMedia, 2500);
  }

  /* ========== 4. 设置面板 ========== */
  function installSettingsPanel() {
    let panel = null;
    let pendingOpen = false;
    const openPanel = () => {
      if (!panel || !document.body) {
        pendingOpen = true;
        return;
      }
      if (!panel.isConnected) document.body.appendChild(panel);
      panel.style.display = 'flex';
    };
    GM_registerMenuCommand('🎬 画质设置', openPanel);
    const panelStyle = `
#qp-panel{position:fixed;inset:0;z-index:999999;display:none;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;background:rgba(20,24,33,.46);backdrop-filter:blur(6px)}
#qp-panel .qp-wrapper{width:100%;max-width:416px;max-height:86vh;overflow-y:auto;padding:20px;box-sizing:border-box;background:#fff;color:#18191c;border:1px solid rgba(255,255,255,.8);border-radius:22px;box-shadow:0 20px 50px rgba(15,23,42,.22),0 2px 10px rgba(0,174,236,.08);display:flex;flex-direction:column;gap:12px;font-size:14px;line-height:1.45;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Segoe UI",sans-serif;animation:qpPanelIn .2s cubic-bezier(.22,1,.36,1)}
@keyframes qpPanelIn{from{opacity:0;transform:translateY(10px) scale(.96)}to{opacity:1;transform:translateY(0) scale(1)}}
#qp-panel .qp-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding-bottom:6px}
#qp-panel .qp-brand{display:flex;align-items:center;gap:10px}
#qp-panel .qp-brand-icon{width:36px;height:36px;border-radius:12px;background:linear-gradient(135deg,#fff0f5,#e8f7fe);border:1px solid #f5dce6;display:flex;align-items:center;justify-content:center;flex-shrink:0}
#qp-panel .qp-brand-title{font-size:17px;font-weight:700;color:#18191c;letter-spacing:.2px;display:flex;align-items:center;gap:6px}
#qp-panel .qp-pill{font-size:11px;font-weight:700;color:#fb7299;background:#fff0f5;padding:2px 8px;border-radius:999px}
#qp-panel .qp-brand-sub{font-size:12px;color:#9499a0;margin-top:1px}
#qp-panel .qp-icon-close{width:30px;height:30px;border:none;border-radius:999px;background:#f4f6f9;color:#61666d;font-size:18px;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:all .16s ease}
#qp-panel .qp-icon-close:hover{background:#ffe9f0;color:#fb7299;transform:rotate(90deg)}
#qp-panel .qp-group{background:#f7f9fc;border:1px solid #edf1f7;border-radius:16px;padding:10px 14px;display:flex;flex-direction:column;gap:4px}
#qp-panel .qp-group-title{font-size:12px;font-weight:700;color:#00a1d6;letter-spacing:.4px;margin-bottom:2px;display:flex;align-items:center;gap:5px}
#qp-panel .qp-row{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:7px 0}
#qp-panel .qp-row+.qp-row{border-top:1px dashed #e6ebf2}
#qp-panel .qp-label-wrap{display:flex;flex-direction:column;gap:2px;min-width:0}
#qp-panel .qp-label{color:#23272f;font-size:13.5px;font-weight:600}
#qp-panel .qp-desc{color:#8c939d;font-size:11.5px;line-height:1.35}
#qp-panel select{padding:6px 12px;border:1px solid #dce2ec;border-radius:10px;background:#fff;color:#18191c;font-size:13px;font-weight:600;cursor:pointer;outline:none;transition:border-color .16s,box-shadow .16s}
#qp-panel select:hover,#qp-panel select:focus{border-color:#00aeec;box-shadow:0 0 0 3px rgba(0,174,236,.14)}
#qp-panel .switch{cursor:pointer;display:inline-block;flex-shrink:0;width:44px;height:24px;background:#d2d8e2;border-radius:999px;position:relative;transition:background .24s ease}
#qp-panel .switch[data-status='on']{background:linear-gradient(135deg,#00aeec,#29c7ff);box-shadow:0 2px 8px rgba(0,174,236,.28)}
#qp-panel .switch:after{content:'';position:absolute;top:3px;left:3px;width:18px;height:18px;background:#fff;border-radius:50%;transition:left .24s cubic-bezier(.34,1.56,.64,1);box-shadow:0 1px 4px rgba(0,0,0,.18)}
#qp-panel .switch[data-status='on']:after{left:23px}
#qp-panel .qp-footer{display:flex;flex-direction:column;gap:8px;margin-top:2px}
#qp-panel .qp-tip{text-align:center;font-size:11.5px;color:#9499a0}
#qp-panel .qp-close-btn{width:100%;padding:11px 16px;background:linear-gradient(135deg,#00aeec,#26c6ff);color:#fff;border:none;border-radius:12px;cursor:pointer;font-size:14px;font-weight:700;letter-spacing:.3px;box-shadow:0 6px 16px rgba(0,174,236,.28);transition:transform .16s,box-shadow .16s}
#qp-panel .qp-close-btn:hover{transform:translateY(-1px);box-shadow:0 8px 20px rgba(0,174,236,.36)}
#qp-panel .qp-close-btn:active{transform:translateY(0)}
`;
    const addPanelStyle = () => {
      if (document.getElementById('bfq-settings-style')) return;
      const style = document.createElement('style');
      style.id = 'bfq-settings-style';
      style.textContent = panelStyle;
      (document.head || document.documentElement).appendChild(style);
    };
    if (document.head || document.documentElement) addPanelStyle();
    else document.addEventListener('DOMContentLoaded', addPanelStyle, { once: true });

    panel = document.createElement('div');
    panel.id = 'qp-panel';
    panel.innerHTML = `
    <div class="qp-wrapper">
      <div class="qp-head">
        <div class="qp-brand">
          <div class="qp-brand-icon" aria-hidden="true">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
              <path d="M7.5 3.8L10 6.5M16.5 3.8L14 6.5" stroke="#fb7299" stroke-width="2" stroke-linecap="round"/>
              <rect x="3" y="6.5" width="18" height="13.5" rx="4.5" fill="#fff" stroke="#00aeec" stroke-width="2"/>
              <circle cx="9" cy="12.8" r="1.4" fill="#fb7299"/>
              <circle cx="15" cy="12.8" r="1.4" fill="#fb7299"/>
              <path d="M10.2 15.8C10.9 16.5 13.1 16.5 13.8 15.8" stroke="#00aeec" stroke-width="1.6" stroke-linecap="round"/>
            </svg>
          </div>
          <div>
            <div class="qp-brand-title">未登录自由看 <span class="qp-pill">Freeview</span></div>
            <div class="qp-brand-sub">画质 · 评论 · 直播 · 播放增强</div>
          </div>
        </div>
        <button class="qp-icon-close" type="button" aria-label="关闭">×</button>
      </div>

      <div class="qp-group">
        <div class="qp-group-title">✨ 画质与播放</div>
        <div class="qp-row">
          <div class="qp-label-wrap">
            <span class="qp-label">偏好分辨率</span>
            <span class="qp-desc">自动适配视频实际最高清晰度</span>
          </div>
          <select data-key="preferQuality">
            <option value="1080" ${options.preferQuality === '1080' ? 'selected' : ''}>1080p 高清</option>
            <option value="720" ${options.preferQuality === '720' ? 'selected' : ''}>720p 清晰</option>
            <option value="480" ${options.preferQuality === '480' ? 'selected' : ''}>480p 流畅</option>
            <option value="360" ${options.preferQuality === '360' ? 'selected' : ''}>360p 省流</option>
          </select>
        </div>
        <div class="qp-row">
          <div class="qp-label-wrap">
            <span class="qp-label">切换时暂停播放</span>
            <span class="qp-desc">切档期间暂停，完成后自动继续</span>
          </div>
          <span class="switch" data-key="isWaitUntilHighQualityLoaded" data-status="${options.isWaitUntilHighQualityLoaded ? 'on' : 'off'}"></span>
        </div>
      </div>

      <div class="qp-group">
        <div class="qp-group-title">💬 评论区</div>
        <div class="qp-row">
          <div class="qp-label-wrap">
            <span class="qp-label">解锁全部评论</span>
            <span class="qp-desc">保持 B 站官方原生评论样式，无样式破坏</span>
          </div>
          <span class="switch" data-key="enableCommentUnlock" data-status="${options.enableCommentUnlock ? 'on' : 'off'}"></span>
        </div>
      </div>

      <div class="qp-group">
        <div class="qp-group-title">📺 直播与解锁模式</div>
        <div class="qp-row">
          <div class="qp-label-wrap">
            <span class="qp-label">直播分区连续加载</span>
            <span class="qp-desc">未登录浏览直播分区时自动兜底翻页</span>
          </div>
          <span class="switch" data-key="enableLiveAreaUnlock" data-status="${options.enableLiveAreaUnlock ? 'on' : 'off'}"></span>
        </div>
        <div class="qp-row">
          <div class="qp-label-wrap">
            <span class="qp-label">画质解锁模式</span>
            <span class="qp-desc">两种模式均保留模拟登录与原生评论区</span>
          </div>
          <select data-key="qualityUnlockMode">
            <option value="protocol" ${options.enableProtocolUnlock ? 'selected' : ''}>协议级解锁（推荐）</option>
            <option value="trial" ${!options.enableProtocolUnlock ? 'selected' : ''}>客户端无限试用</option>
          </select>
        </div>
      </div>

      <div class="qp-footer">
        <div class="qp-tip">修改自动保存 · 切换核心模式后刷新页面生效</div>
        <button class="qp-close-btn" type="button">完成设置</button>
      </div>
    </div>`;

    // 等待 body 加载完成再添加面板
    const addPanel = () => {
      if (panel.isConnected) return;
      if (document.body) {
        document.body.appendChild(panel);
        if (pendingOpen) { pendingOpen = false; openPanel(); }
      } else {
        document.addEventListener('DOMContentLoaded', addPanel, { once: true });
      }
    };
    addPanel();

    /* 注册 GM 菜单 & 播放器入口 */
    let settingsEntry = null;
    const addSettingsEntry = () => {
      if (settingsEntry?.isConnected) return;

      const others = document.querySelector('.bpx-player-ctrl-setting-others-content');
      if (!others) return;

      settingsEntry = document.createElement('div');
      settingsEntry.textContent = '✨ 脚本设置 ›';
      settingsEntry.style.cssText = 'cursor:pointer;height:24px;line-height:24px;padding:0 8px;margin-top:4px;border-radius:6px;transition:background .18s,color .18s';
      settingsEntry.onmouseenter = () => { settingsEntry.style.background = 'rgba(0,174,236,0.16)'; settingsEntry.style.color = '#00aeec'; };
      settingsEntry.onmouseleave = () => { settingsEntry.style.background = ''; settingsEntry.style.color = ''; };
      settingsEntry.onclick = openPanel;
      others.appendChild(settingsEntry);
    };

    let entryMountTimer = null;
    const scheduleSettingsEntry = () => {
      if (settingsEntry?.isConnected || entryMountTimer) return;
      entryMountTimer = setTimeout(() => {
        entryMountTimer = null;
        addSettingsEntry();
      }, 100);
    };
    const settingsObserver = new MutationObserver(scheduleSettingsEntry);

    const startObserving = () => {
      addPanel();
      addSettingsEntry();
      settingsObserver.observe(document.body, { childList: true, subtree: true });
    };

    if (document.body) {
      startObserving();
    } else {
      document.addEventListener('DOMContentLoaded', startObserving, { once: true });
    }

    /* 事件绑定：即时存储 */
    const closePanel = () => { panel.style.display = 'none'; };
    panel.querySelector('.qp-close-btn')?.addEventListener('click', closePanel);
    panel.querySelector('.qp-icon-close')?.addEventListener('click', closePanel);
    panel.querySelectorAll('[data-key]').forEach(el => {
      if (el.tagName === 'SELECT') {
        el.onchange = e => {
          const value = e.target.value;
          const key = el.dataset.key;
          if (key === 'qualityUnlockMode') {
            options.enableProtocolUnlock = value === 'protocol';
            GM_setValue('enableProtocolUnlock', options.enableProtocolUnlock);
          } else {
            options.preferQuality = value;
            _manualQualityChoice = 0;
            _dropWatchCapQn = 0;
            _dropWatchLastCur = 0;
            _dropWatchStuckStreak = 0;
            _dropWatchFirstStuckAt = 0;
            GM_setValue(key, value);
          }
        };
      } else {
        el.onclick = () => {
          const newStatus = el.dataset.status === 'on' ? 'off' : 'on';
          el.dataset.status = newStatus;
          const isOn = newStatus === 'on';
          const key = el.dataset.key;

          if (key === 'isWaitUntilHighQualityLoaded') {
            options.isWaitUntilHighQualityLoaded = isOn;
          } else if (key === 'enableCommentUnlock') {
            options.enableCommentUnlock = isOn;
          } else if (key === 'enableLiveAreaUnlock') {
            options.enableLiveAreaUnlock = isOn;
          } else if (key === 'enableProtocolUnlock') {
            options.enableProtocolUnlock = isOn;
          }

          GM_setValue(key, isOn);
        };
      }
    });

    // 支持 ESC 键关闭面板
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && panel.style.display === 'flex') {
        panel.style.display = 'none';
      }
    });

    // 点击背景关闭面板
    panel.addEventListener('click', (e) => {
      if (e.target === panel) {
        panel.style.display = 'none';
      }
    });
  }
})();
