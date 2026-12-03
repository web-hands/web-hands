// Extension service worker. Permissions are added to manifest.json only when a feature needs them.
chrome.runtime.onInstalled.addListener(() => {
  console.log('web-hands installed');
});
