export default {
  stories: ["../src/**/*.stories.@(js|jsx)"],
  addons: [],
  framework: { name: "@storybook/react-vite", options: {} },
  features: { menuOnboardingChecklist: false, sidebarOnboardingChecklist: false },
  core: process.env.STORYBOOK_ALLOWED_HOST
    ? { allowedHosts: [process.env.STORYBOOK_ALLOWED_HOST] }
    : {},
};
