import React from "react";
import { MemoryRouter } from "react-router-dom";
import { AppStyles } from "../src/app-styles.jsx";

export const decorators = [Story => React.createElement(React.Fragment, null, React.createElement(AppStyles), React.createElement(MemoryRouter, null, React.createElement(Story)))];

export default {
  parameters: {
    layout: "fullscreen",
    controls: { expanded: true },
    a11y: { test: "error" },
  },
};
