Test-only certificates for `test/alexa.test.mjs`: a pretend Alexa signing chain (leaf for
echo-api.amazon.com plus an intermediate) under `test-root.pem`, which only the tests trust.
`test-leaf-key.pem` signs the test requests. Nothing outside the tests trusts any of this.
Made with openssl, valid for 100 years from December 2026.

`amazon-echo-api-2023.pem` is Amazon's real, public Alexa signing chain from
https://s3.amazonaws.com/echo.api/echo-api-cert-12.pem (valid March–December 2023). It ends in
cross-signed copies of Amazon's and Starfield's roots, and the test checks that it leads to
Node's own trusted roots for a date inside its validity.
