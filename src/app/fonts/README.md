# Local fonts

Nunito v32 and Rubik v31 variable WOFF2 subsets come from the Google Fonts CSS API response for [Nunito 300–700 and Rubik 400–900](https://fonts.googleapis.com/css2?family=Nunito:wght@300..700&family=Rubik:wght@400..900&display=swap), fetched with a Chrome 131 user agent. All 11 subsets from that response are included; `fonts.css` retains its weight and Unicode ranges and swap behavior. Each font is distributed under its accompanying SIL Open Font License 1.1 file. CSS uses relative local URLs so builds do not need a network connection.

| File                                 | Source                                                                                | Bytes | SHA-256                                                            |
| ------------------------------------ | ------------------------------------------------------------------------------------- | ----: | ------------------------------------------------------------------ |
| `XRXV3I6Li01BKofIOOaBTMnFcQIG.woff2` | [upstream](https://fonts.gstatic.com/s/nunito/v32/XRXV3I6Li01BKofIOOaBTMnFcQIG.woff2) | 28908 | `2d06f2c340ecb52c55153ec56093dc70b167699d7206246570f8ad4800190825` |
| `XRXV3I6Li01BKofIMeaBTMnFcQIG.woff2` | [upstream](https://fonts.gstatic.com/s/nunito/v32/XRXV3I6Li01BKofIMeaBTMnFcQIG.woff2) | 20780 | `b63651df977d08650ff2e598a3979a490f114b59353605e091dd3fdb530f530e` |
| `XRXV3I6Li01BKofIOuaBTMnFcQIG.woff2` | [upstream](https://fonts.gstatic.com/s/nunito/v32/XRXV3I6Li01BKofIOuaBTMnFcQIG.woff2) | 13040 | `d107f72673f443b440185eea74262d7aecbe8fb70150e397334e2ab202c5d301` |
| `XRXV3I6Li01BKofIO-aBTMnFcQIG.woff2` | [upstream](https://fonts.gstatic.com/s/nunito/v32/XRXV3I6Li01BKofIO-aBTMnFcQIG.woff2) | 35464 | `511ce967375fd2d924483d798f1086a533259fc675181f62944ec1176fe8786d` |
| `XRXV3I6Li01BKofINeaBTMnFcQ.woff2`   | [upstream](https://fonts.gstatic.com/s/nunito/v32/XRXV3I6Li01BKofINeaBTMnFcQ.woff2)   | 39152 | `20fc9b6fc618e7c3c68d3ac750a2a5dfbceb8521675458d2cea580b5693e4798` |
| `iJWKBXyIfDnIV7nErXyw023e1Ik.woff2`  | [upstream](https://fonts.gstatic.com/s/rubik/v31/iJWKBXyIfDnIV7nErXyw023e1Ik.woff2)   | 32480 | `fa1623ef550cb4742dc8a7449d30385f9ed0b453e85eb9c49b07c3dfcf945540` |
| `iJWKBXyIfDnIV7nMrXyw023e1Ik.woff2`  | [upstream](https://fonts.gstatic.com/s/rubik/v31/iJWKBXyIfDnIV7nMrXyw023e1Ik.woff2)   | 12288 | `79891522e6f702d4f365da6048b12acb0b453dd7b0705a431f2b10f4400896a4` |
| `iJWKBXyIfDnIV7nFrXyw023e1Ik.woff2`  | [upstream](https://fonts.gstatic.com/s/rubik/v31/iJWKBXyIfDnIV7nFrXyw023e1Ik.woff2)   | 15108 | `963fc62d2cf3e59e6f338db71b85b5ea86dd009fff859116d51a31a9b98d1d30` |
| `iJWKBXyIfDnIV7nDrXyw023e1Ik.woff2`  | [upstream](https://fonts.gstatic.com/s/rubik/v31/iJWKBXyIfDnIV7nDrXyw023e1Ik.woff2)   |  9352 | `e59af50ac91644907bc91d5a94bfa3be3ec32eac618fa4f841862507b21586ae` |
| `iJWKBXyIfDnIV7nPrXyw023e1Ik.woff2`  | [upstream](https://fonts.gstatic.com/s/rubik/v31/iJWKBXyIfDnIV7nPrXyw023e1Ik.woff2)   | 19288 | `b11446f4d0b897435488492cdc6cd612f33748e2b010ac79eff74ea861cf8970` |
| `iJWKBXyIfDnIV7nBrXyw023e.woff2`     | [upstream](https://fonts.gstatic.com/s/rubik/v31/iJWKBXyIfDnIV7nBrXyw023e.woff2)      | 35324 | `99ec7ccb40cf143f977c893649deece6cc2dcc7c0ff82ebf84b6584090f207ea` |

## Fallback faces

`fallback.css` keeps the page still when a font arrives late. Its faces are fonts of the phone (Arial on Apple devices, Liberation Sans of the same widths on Linux, Roboto on Android) with the metrics of the brand font; they stand after it in the font stacks. For every used weight and for Latin and Cyrillic apart:

- `size-adjust` is the width of all interface texts (`src/i18n/messages`, without `admin.json`) in the brand font divided by their width in the system font;
- `ascent-override` and `descent-override` are those of the brand font divided by `size-adjust`.

A new brand font or weight needs new numbers. `tests/e2e/phone-controls.spec.ts` checks the start button of the home page on the system it runs on.
