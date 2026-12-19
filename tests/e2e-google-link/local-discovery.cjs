const http = require('node:http');
const https = require('node:https');

// Redirect only the Google discovery request into the local OpenID provider. Intercept at the
// transport so this also applies when Next bundles the provider dependencies.
const originalRequest = https.request;
https.request = function (url, ...args) {
  if (url === 'https://accounts.google.com/.well-known/openid-configuration') {
    return http.request('http://127.0.0.1:4139/.well-known/openid-configuration', ...args);
  }
  return originalRequest.call(this, url, ...args);
};
