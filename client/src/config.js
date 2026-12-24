// Application Configuration
// Edit this file to customize your booking system settings

export const config = {
  // Business Information
  businessName: 'EducatOrr',
  businessDescription: 'Schedule your tutoring session in just a few steps',

  // General Booking Settings
  booking: {
    // How many days in advance can clients book?
    advanceBookingDays: 90,

    // Allow booking on weekends? (Can be overridden per school)
    allowWeekends: false,
  },

  // Location Options
  locationOptions: {
    // Allow clients to enter a custom location
    allowCustomLocation: true,

    // Custom location default session duration (in minutes)
    customLocationSessionDuration: 60,

    // Placeholder text for custom location input
    customLocationPlaceholder: 'Enter your preferred meeting location...',

    // Help text for custom location
    customLocationHelp: 'Please provide a specific address or location name'
  }
}

export default config
