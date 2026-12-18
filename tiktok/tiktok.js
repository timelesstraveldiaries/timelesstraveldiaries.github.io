/*
 * Post to TikTok — Timeless Travel Diaries
 *
 * This page never sees the TikTok client secret or the user's access token.
 * Every TikTok API call goes through the local helper
 * (tools/tiktok-helper/tiktok_helper.py) that runs on the creator's own
 * computer at the address below.
 */
(function () {
  "use strict";

  var HELPER = "http://127.0.0.1:8765";
  var STATE_KEY = "ttd_tiktok_oauth_state";

  var PRIVACY_LABELS = {
    PUBLIC_TO_EVERYONE: "Everyone",
    MUTUAL_FOLLOW_FRIENDS: "Friends",
    FOLLOWER_OF_CREATOR: "Followers",
    SELF_ONLY: "Only me"
  };
  var MUSIC_URL = "https://www.tiktok.com/legal/page/global/music-usage-confirmation/en";
  var BRANDED_URL = "https://www.tiktok.com/legal/page/global/bc-policy/en";

  function $(id) { return document.getElementById(id); }

  function helper(path, options) {
    options = options || {};
    var init = { method: options.method || "GET", headers: {} };
    if (options.body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    return fetch(HELPER + path, init).catch(function () {
      var err = new Error("The publishing helper on this computer isn't reachable. Start it, then try again.");
      err.status = 0;
      throw err;
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok || (data.error && data.error.code && data.error.code !== "ok")) {
          var err = new Error(describeError(data));
          err.data = data;
          err.status = res.status;
          throw err;
        }
        return data;
      });
    });
  }

  function describeError(data) {
    var e = data && data.error;
    if (!e) return "Something went wrong.";
    if (typeof e === "string") return data.message || e;
    var known = {
      not_connected: "Connect your TikTok account first.",
      access_token_invalid: "Your TikTok connection has expired. Please connect again.",
      scope_not_authorized: "Timeless Travel Diaries wasn't given permission to post. Please connect again and allow posting.",
      spam_risk_too_many_posts: "TikTok's daily posting limit for this account has been reached. Please try again later.",
      spam_risk_user_banned_from_posting: "TikTok isn't allowing this account to post right now.",
      reached_active_user_cap: "TikTok's daily posting quota for this app has been reached. Please try again later.",
      unaudited_client_can_only_post_to_private_accounts: "While this app is in review, TikTok only allows posting to a private account. Set the TikTok account to private and try again.",
      privacy_level_option_mismatch: "Please choose who can view this video again.",
      rate_limit_exceeded: "Too many requests to TikTok. Please wait a minute and try again."
    };
    return known[e.code] || e.message || e.code || "Something went wrong.";
  }

  function show(id, visible) { $(id).hidden = !visible; }

  /* ------------------------------------------------------------------ */
  /* Callback page: /tiktok/callback/                                    */
  /* ------------------------------------------------------------------ */
  function runCallback() {
    var params = new URLSearchParams(window.location.search);
    var code = params.get("code");
    var state = params.get("state");
    var error = params.get("error");
    var expected = sessionStorage.getItem(STATE_KEY);
    sessionStorage.removeItem(STATE_KEY);
    // Keep the one-time code out of the address bar and history.
    history.replaceState(null, "", window.location.pathname);

    function fail(message) {
      $("callback-title").textContent = "We couldn't connect your TikTok account";
      $("callback-message").textContent = message;
      show("callback-back", true);
    }

    if (error) {
      return fail(params.get("error_description") || "TikTok didn't allow the connection. You can try again.");
    }
    if (!code || !state || state !== expected) {
      return fail("This sign-in link didn't come from this page, so it was ignored. Please start again from Post to TikTok.");
    }
    helper("/exchange", { method: "POST", body: { code: code } })
      .then(function () {
        $("callback-title").textContent = "Connected";
        $("callback-message").textContent = "Your TikTok account is connected. Taking you back…";
        setTimeout(function () { window.location.replace("../"); }, 900);
      })
      .catch(function (err) {
        fail(err.message);
      });
  }

  /* ------------------------------------------------------------------ */
  /* Main page: /tiktok/                                                 */
  /* ------------------------------------------------------------------ */
  var creator = null;
  var video = { file: null, duration: 0 };
  var pollTimer = null;

  function runMain() {
    $("retry-helper").addEventListener("click", start);
    $("connect-button").addEventListener("click", connect);
    $("disconnect-button").addEventListener("click", disconnect);
    $("video-input").addEventListener("change", onVideoChosen);
    $("privacy-select").addEventListener("change", refreshForm);
    $("disclose-toggle").addEventListener("change", refreshForm);
    $("your-brand").addEventListener("change", refreshForm);
    $("branded-content").addEventListener("change", refreshForm);
    $("post-form").addEventListener("submit", onPost);
    $("post-another").addEventListener("click", resetComposer);
    start();
  }

  function start() {
    ["helper-card", "connect-card", "account-card", "compose-card", "status-card"].forEach(function (id) { show(id, false); });
    $("helper-error").textContent = "";
    helper("/session")
      .then(function (session) {
        if (session.connected) {
          loadCreator();
        } else {
          show("connect-card", true);
        }
      })
      .catch(function (err) {
        show("helper-card", true);
        if (err.status === 403) $("helper-error").textContent = err.message;
      });
  }

  function randomState() {
    var bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    return Array.prototype.map.call(bytes, function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
  }

  function connect() {
    $("connect-error").textContent = "";
    helper("/config")
      .then(function (cfg) {
        var state = randomState();
        sessionStorage.setItem(STATE_KEY, state);
        var url = new URL("https://www.tiktok.com/v2/auth/authorize/");
        url.searchParams.set("client_key", cfg.client_key);
        url.searchParams.set("scope", cfg.scope);
        url.searchParams.set("response_type", "code");
        url.searchParams.set("redirect_uri", cfg.redirect_uri);
        url.searchParams.set("state", state);
        window.location.assign(url.toString());
      })
      .catch(function (err) { $("connect-error").textContent = err.message; });
  }

  function disconnect() {
    helper("/disconnect", { method: "POST" }).finally(function () {
      creator = null;
      resetComposer();
      start();
    });
  }

  // TikTok asks for fresh creator info every time the posting page is shown.
  function loadCreator() {
    $("creator-error").textContent = "";
    helper("/creator-info", { method: "POST" })
      .then(function (res) {
        creator = res.data || {};
        var avatar = $("creator-avatar");
        if (creator.creator_avatar_url) { avatar.src = creator.creator_avatar_url; avatar.hidden = false; }
        else { avatar.removeAttribute("src"); avatar.hidden = true; }
        $("creator-avatar").alt = creator.creator_nickname ? creator.creator_nickname + "'s profile photo" : "";
        $("creator-nickname").textContent = creator.creator_nickname || "TikTok account";
        $("creator-username").textContent = creator.creator_username ? "@" + creator.creator_username : "";
        show("account-card", true);
        buildComposer();
        show("compose-card", true);
      })
      .catch(function (err) {
        show("account-card", true);
        $("creator-nickname").textContent = "TikTok account";
        $("creator-error").textContent = err.message;
        if (err.data && err.data.error && (err.data.error.code === "access_token_invalid" || err.data.error.code === "not_connected")) {
          show("account-card", false);
          show("connect-card", true);
        }
        // Any other error (for example a posting limit) means this attempt stops here.
      });
  }

  function buildComposer() {
    var select = $("privacy-select");
    while (select.options.length > 1) select.remove(1);
    select.selectedIndex = 0; // no default choice
    (creator.privacy_level_options || []).forEach(function (value) {
      var opt = document.createElement("option");
      opt.value = value;
      opt.textContent = PRIVACY_LABELS[value] || value;
      select.appendChild(opt);
    });

    setInteraction("allow-comment", "comment-wrap", creator.comment_disabled);
    setInteraction("allow-duet", "duet-wrap", creator.duet_disabled);
    setInteraction("allow-stitch", "stitch-wrap", creator.stitch_disabled);

    $("disclose-toggle").checked = false;
    $("your-brand").checked = false;
    $("branded-content").checked = false;
    var max = creator.max_video_post_duration_sec;
    $("video-hint").textContent = "MP4 or MOV recommended." + (max ? " Up to " + formatDuration(max) + " long." : "");
    refreshForm();
  }

  function setInteraction(inputId, wrapId, disabledByCreator) {
    var input = $(inputId);
    input.checked = false; // users must turn these on themselves
    input.disabled = !!disabledByCreator;
    $(wrapId).classList.toggle("disabled", !!disabledByCreator);
    $(wrapId).title = disabledByCreator ? "Turned off in this account's TikTok settings" : "";
  }

  function formatDuration(sec) {
    sec = Math.round(sec);
    var m = Math.floor(sec / 60), s = sec % 60;
    return m ? m + " min" + (s ? " " + s + " s" : "") : s + " seconds";
  }

  function onVideoChosen() {
    var file = $("video-input").files[0];
    var preview = $("video-preview");
    $("video-error").textContent = "";
    video = { file: null, duration: 0 };
    if (preview.src) URL.revokeObjectURL(preview.src);
    if (!file) { preview.removeAttribute("src"); preview.hidden = true; refreshForm(); return; }
    preview.src = URL.createObjectURL(file);
    preview.hidden = false;
    preview.onloadedmetadata = function () {
      var max = creator && creator.max_video_post_duration_sec;
      if (max && preview.duration > max) {
        $("video-error").textContent = "This video is " + formatDuration(preview.duration) +
          " long. This account can post videos up to " + formatDuration(max) + ".";
      } else {
        video = { file: file, duration: preview.duration };
      }
      refreshForm();
    };
    preview.onerror = function () {
      $("video-error").textContent = "This browser can't preview that file. Please choose an MP4 or MOV video.";
      refreshForm();
    };
  }

  function refreshForm() {
    var disclose = $("disclose-toggle").checked;
    var yourBrand = $("your-brand").checked;
    var branded = $("branded-content").checked;
    var select = $("privacy-select");
    var options = (creator && creator.privacy_level_options) || [];
    var onlyPrivate = options.length > 0 && options.every(function (o) { return o === "SELF_ONLY"; });

    $("commercial-box").hidden = !disclose;
    if (!disclose) { $("your-brand").checked = yourBrand = false; $("branded-content").checked = branded = false; }

    // Branded content can't be private.
    var brandedBlocked = select.value === "SELF_ONLY" || onlyPrivate;
    $("branded-content").disabled = brandedBlocked;
    $("branded-wrap").classList.toggle("disabled", brandedBlocked);
    $("branded-wrap").title = brandedBlocked ? "Visibility for branded content can't be private" : "";
    $("branded-hint").textContent = brandedBlocked
      ? "Visibility for branded content can't be private."
      : "You are promoting another brand or a third party.";
    if (brandedBlocked && branded) { $("branded-content").checked = branded = false; }

    Array.prototype.forEach.call(select.options, function (opt) {
      if (opt.value === "SELF_ONLY") {
        opt.disabled = branded;
        opt.title = branded ? "Branded content visibility cannot be set to private." : "";
      }
    });

    var label = "";
    if (branded) label = "Your video will be labeled as 'Paid partnership'.";
    else if (yourBrand) label = "Your video will be labeled as 'Promotional content'.";
    $("commercial-label").textContent = label;

    $("privacy-hint").textContent = onlyPrivate
      ? "While Timeless Travel Diaries is in TikTok's app review, posts can only be private (Only me)."
      : "";

    var consent = $("consent-text");
    consent.textContent = "";
    consent.appendChild(document.createTextNode("By posting, you agree to TikTok's "));
    if (branded) {
      consent.appendChild(link(BRANDED_URL, "Branded Content Policy"));
      consent.appendChild(document.createTextNode(" and "));
    }
    consent.appendChild(link(MUSIC_URL, "Music Usage Confirmation"));
    consent.appendChild(document.createTextNode("."));

    var commercialMissing = disclose && !yourBrand && !branded;
    var ready = !!creator && !!video.file && !!select.value && !commercialMissing;
    var button = $("post-button");
    button.disabled = !ready;
    button.title = commercialMissing
      ? "You need to indicate if your content promotes yourself, a third party, or both."
      : "";
  }

  function link(href, text) {
    var a = document.createElement("a");
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = text;
    return a;
  }

  /* --------------------------- posting ------------------------------ */
  function setStep(name, state) {
    var li = document.querySelector('#status-steps li[data-step="' + name + '"]');
    li.classList.remove("active", "done", "failed");
    if (state) li.classList.add(state);
  }

  function onPost(event) {
    event.preventDefault();
    $("post-error").textContent = "";
    var file = video.file;
    if (!file) return;
    var body = {
      title: $("title-input").value,
      privacy_level: $("privacy-select").value,
      disable_comment: !$("allow-comment").checked,
      disable_duet: !$("allow-duet").checked,
      disable_stitch: !$("allow-stitch").checked,
      brand_organic_toggle: $("disclose-toggle").checked && $("your-brand").checked,
      brand_content_toggle: $("disclose-toggle").checked && $("branded-content").checked,
      video_size: file.size
    };

    $("post-button").disabled = true;
    show("compose-card", false);
    show("status-card", true);
    show("post-another", false);
    ["init", "upload", "process", "done"].forEach(function (s) { setStep(s, null); });
    $("upload-progress").value = 0;
    $("status-message").textContent = "It can take a few minutes for TikTok to process your video, and it may not show on your profile straight away.";
    setStep("init", "active");

    helper("/publish/init", { method: "POST", body: body })
      .then(function (res) {
        setStep("init", "done");
        setStep("upload", "active");
        return upload(res.publish_id, file).then(function () { return res.publish_id; });
      })
      .then(function (publishId) {
        setStep("upload", "done");
        setStep("process", "active");
        poll(publishId, 0);
      })
      .catch(failPost);
  }

  function upload(publishId, file) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open("PUT", HELPER + "/publish/upload?publish_id=" + encodeURIComponent(publishId));
      xhr.setRequestHeader("Content-Type", file.type || "video/mp4");
      xhr.upload.onprogress = function (e) {
        if (e.lengthComputable) $("upload-progress").value = Math.round((e.loaded / e.total) * 100);
      };
      xhr.onload = function () {
        var data = {};
        try { data = JSON.parse(xhr.responseText); } catch (e) { /* ignore */ }
        if (xhr.status >= 200 && xhr.status < 300) { $("upload-progress").value = 100; resolve(data); }
        else { var err = new Error(describeError(data)); err.data = data; reject(err); }
      };
      xhr.onerror = function () { reject(new Error("The video couldn't be sent. Check that the publishing helper is still running.")); };
      xhr.send(file);
    });
  }

  function poll(publishId, attempt) {
    helper("/publish/status?publish_id=" + encodeURIComponent(publishId))
      .then(function (res) {
        var d = res.data || {};
        if (d.status === "PUBLISH_COMPLETE") {
          setStep("process", "done");
          setStep("done", "done");
          var privacy = $("privacy-select").value;
          $("status-message").textContent = privacy === "SELF_ONLY"
            ? "Your video is on TikTok. It's set to Only me, so open your TikTok profile to see it."
            : "Your video is on TikTok. It may take a few minutes to appear on your profile.";
          show("post-another", true);
          return;
        }
        if (d.status === "FAILED") {
          return failPost(new Error("TikTok couldn't post the video" + (d.fail_reason ? " (" + d.fail_reason.replace(/_/g, " ") + ")" : "") + "."));
        }
        if (attempt >= 120) {
          $("status-message").textContent = "TikTok is still processing the video. You can check your TikTok profile in a few minutes.";
          show("post-another", true);
          return;
        }
        pollTimer = setTimeout(function () { poll(publishId, attempt + 1); }, 3000);
      })
      .catch(failPost);
  }

  function failPost(err) {
    ["init", "upload", "process"].forEach(function (s) {
      var li = document.querySelector('#status-steps li[data-step="' + s + '"]');
      if (li.classList.contains("active")) setStep(s, "failed");
    });
    $("status-message").textContent = err.message;
    show("post-another", true);
  }

  function resetComposer() {
    clearTimeout(pollTimer);
    $("video-input").value = "";
    onVideoChosen();
    show("status-card", false);
    if (creator) loadCreator();
  }

  document.addEventListener("DOMContentLoaded", function () {
    if (document.body.dataset.page === "callback") runCallback();
    else runMain();
  });
})();
