const js = require('@eslint/js');
const tseslint = require("typescript-eslint");
module.exports = tseslint.config({ ignores: ['dist/**', 'release/**', 'scripts/**'] }, js.configs.recommended, ...tseslint.configs.recommended);
