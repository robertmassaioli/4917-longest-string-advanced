import React from "react";
import { MemoryRouter } from "react-router-dom";
import "../src/styles.css";

export const decorators = [Story => React.createElement(MemoryRouter, null, React.createElement(Story))];

export default {
  parameters: {
    layout: "fullscreen",
    controls: { expanded: true },
    a11y: { test: "error" },
  },
};
